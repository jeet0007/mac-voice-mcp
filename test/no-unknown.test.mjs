// No unknowns: `unknown` in src/ and hooks/ only where raw data is parsed or a caught error is carried. See docs/development.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The parsers and raw reads that may take or return `unknown`, by file and name. */
const ALLOWED = [
  {
    file: "hooks/voice-shapes.d.mts",
    names: ["parseEntry", "parseCall", "parseMark", "parsePhase", "parseSpeakArgs", "parseCallArgs"],
    reason: "parsers: they narrow a shared file's JSON or a tool call's input into a precise type",
  },
  { file: "hooks/voice-shapes.d.mts", names: ["errorMessage", "toError"], reason: "the one place a caught error becomes a string or an Error" },
  { file: "hooks/voice-files.d.mts", names: ["readJson"], reason: "a raw JSON read: its result goes straight into a parser" },
  { file: "hooks/register.tsx", names: ["readJson"], reason: "a raw JSON read: its result goes straight into a parser" },
];

// `unknown` anywhere outside a string: as a type it can follow `=>`, `readonly`, `?` or `satisfies` too.
const UNKNOWN = /\bunknown\b/;
const noStrings = (line) => line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
// What a caught error may do: become a message or an Error, narrow with instanceof, or be thrown on unchanged.
const errorUses = (name) => [
  new RegExp(`\\b(?:errorMessage|toError)\\(${name}\\)`, "g"),
  new RegExp(`\\b${name} instanceof \\w+ \\? ${name}\\b`, "g"),
  new RegExp(`\\b${name} instanceof\\b`, "g"),
  new RegExp(`\\bthrow ${name}\\b`, "g"),
];

function sources(dir) {
  return readdirSync(path.join(ROOT, dir), { recursive: true })
    .filter((f) => /\.(ts|tsx|d\.mts)$/.test(f))
    .map((f) => path.join(dir, f));
}

const code = (line) => line.replace(/(^|\s)\/\/.*$/, "$1");
const indent = (line) => line.length - line.trimStart().length;

/** The rest of the handler: its line after the parameter, then every line indented deeper. */
function handlerBody(lines, i, after) {
  const body = [after];
  for (let j = i + 1; j < lines.length && (lines[j].trim() === "" || indent(lines[j]) > indent(lines[i])); j++) body.push(code(lines[j]));
  return body.join("\n");
}

/** Why `unknown` on this line isn't allowed, or null when it is. */
function offence(file, lines, i) {
  const line = code(lines[i]);
  if (!UNKNOWN.test(noStrings(line)) || /^\s*\*/.test(line)) return null;
  const parser = ALLOWED.find((a) => a.file === file && a.names.some((n) => new RegExp(`\\b(?:function\\s+${n}|const ${n} =)`).test(line)));
  if (parser) return null;
  const param = line.match(/\(?(\w+): unknown\)(?:: [\w<>]+)? =>|catch \((\w+): unknown\)/);
  if (param) {
    const name = param[1] ?? param[2];
    let body = handlerBody(lines, i, line.slice(param.index + param[0].length));
    for (const use of errorUses(name)) body = body.replace(use, "");
    return new RegExp(`\\b${name}\\b`).test(body) ? `${name} is used other than through errorMessage, toError, instanceof or a rethrow` : null;
  }
  return "unknown outside a parser or a caught error";
}

function offences() {
  return [...sources("src"), ...sources("hooks")].flatMap((file) => {
    const lines = readFileSync(path.join(ROOT, file), "utf8").split("\n");
    return lines.flatMap((l, i) => {
      const why = offence(file, lines, i);
      return why ? [`${file}:${i + 1}: ${why}: ${l.trim()}`] : [];
    });
  });
}

test("unknown appears only in parsers, raw JSON reads and caught errors", () => {
  assert.ok(sources("src").length > 20, "found the sources");
  assert.deepEqual(offences(), [], "type it: parse raw data into a precise type, or pass a caught error to errorMessage");
});

test("the scan catches the forms the rule forbids", () => {
  const caught = (src, file = "src/x.ts") => offence(file, src.split("\n"), 0) !== null;
  assert.ok(caught("const m = x as { action?: unknown };"));
  assert.ok(caught("let msg: Record<string, unknown>;"));
  assert.ok(caught("let p: Promise<unknown> | undefined;"));
  assert.ok(caught("const r = f as unknown as [RegExp, string];"));
  assert.ok(caught("function parseEntry(raw: unknown): Entry | null;"), "a parser outside the allowlist");
  assert.ok(caught("p.catch((e: unknown) => {\n  failure = e;\n});"), "a caught error stored as it is");
  assert.ok(!caught("p.catch((e: unknown) => log(errorMessage(e)));"));
  assert.ok(!caught("p.then(f, (err: unknown) => {\n  if (err instanceof CancelledError) return;\n  throw err;\n});"));
  assert.ok(!caught('const s = "unknown";'));
  assert.ok(!caught("export function parseEntry(raw: unknown): Entry | null;", "hooks/voice-shapes.d.mts"));
});
