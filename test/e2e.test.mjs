/**
 * End-to-end: drives the real server over MCP stdio, with stub binaries standing in
 * for say / rec / whisper-cli / whisper-server / brew / system_profiler (see test/fixtures).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, existsSync, lstatSync, readlinkSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sourceTools } from "../scripts/local-test.mjs";
import { handle as hook } from "../hooks/voice-mode-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = path.join(ROOT, "test", "fixtures");
const ENTRY = path.join(ROOT, "dist", "index.js");

/** A fake ggml model: the right magic bytes and enough size to pass validation. */
function fakeModel(dir, name = "ggml-tiny.en.bin") {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const buf = Buffer.alloc(1_100_000);
  buf.writeUInt32LE(0x67676d6c, 0);
  writeFileSync(file, buf);
  return file;
}

/** Fresh sandbox: its own HOME, a log, and a bin dir that "brew install" writes into. */
function sandbox({ installed = true } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "voice-mcp-test-"));
  const home = path.join(dir, "home");
  const brewTarget = path.join(dir, "brew-bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(brewTarget, { recursive: true });
  if (installed) for (const bin of ["rec", "whisper-cli", "whisper-server"]) symlinkSync(path.join(FIXTURES, "installable", bin), path.join(brewTarget, bin));
  const log = path.join(dir, "log.txt");
  writeFileSync(log, "");
  return {
    dir,
    home,
    log,
    readLog: () => readFileSync(log, "utf8"),
    env: (extra = {}) => ({
      HOME: home,
      PATH: [path.join(FIXTURES, "bin"), brewTarget, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      STUB_LOG: log,
      STUB_BREW_TARGET: brewTarget,
      VOICE_MCP_WHISPER_MODEL: "tiny.en",
      VOICE_MCP_RECORDER: "sox",
      VOICE_MCP_CHIME: "0",
      // No test downloads from the internet: a refused port stands in for the model mirror.
      VOICE_MCP_MODEL_BASE_URL: "http://127.0.0.1:9",
      // Don't add Homebrew's folders to PATH: on a real Mac they contain the real tools,
      // and these tests must only ever see the stubs.
      VOICE_MCP_EXTRA_PATH: "",
      // These calls test the process backend (test/native-audio.test.mjs has the native one), and
      // install=true never runs the real swiftc for the worker.
      VOICE_MCP_AUDIO: "process",
      ...extra,
    }),
  };
}

/** The worker stub (test/stubs/audio-worker.mjs) installed as the worker setup built. */
function withWorker(sb) {
  const bin = path.join(sb.home, ".cache", "mac-voice-mcp", "bin", "audio-worker");
  mkdirSync(path.dirname(bin), { recursive: true });
  symlinkSync(path.join(ROOT, "test", "stubs", "audio-worker.mjs"), bin);
  writeFileSync(`${bin}.hash`, createHash("sha256").update(readFileSync(path.join(ROOT, "native", "audio-worker.swift"))).digest("hex"));
}

async function connect(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY], env, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (d) => (stderr += d));
  const client = new Client({ name: "e2e", version: "0" });
  await client.connect(transport);
  return { client, transport, stderr: () => stderr };
}

const text = (r) => r.content.map((c) => c.text).join("\n");

/**
 * Wall-clock limits depend on the machine: shared CI runners can stall for seconds. CI checks the
 * behaviour only; the limit is checked locally (the pre-push hook runs this suite without CI set).
 */
const assertQuick = (since, limitMs = 1500) => {
  if (process.env.CI) return;
  assert.ok(Date.now() - since < limitMs, `took ${Date.now() - since} ms`);
};

test("lists the tools, the prompts, and compact server instructions", async () => {
  const sb = sandbox();
  const { client } = await connect(sb.env());
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["call", "flag", "listen", "say", "speak_and_listen", "voice_setup"]);
    // npm run test:local checks the same set, read from src/server.ts, so its check can't go stale.
    assert.deepEqual(sourceTools(ROOT), tools);
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name).sort();
    assert.deepEqual(prompts, ["call", "setup", "voice_mode"]);
    assert.ok(Buffer.byteLength(client.getInstructions() ?? "") < 2048, "Claude Code truncates instructions at 2 KB");
  } finally {
    await client.close();
  }
});

test("a full turn: rewrites markdown for speech, transcribes via the warm server, reuses it", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env());
  try {
    const r1 = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "## Done\n- all **green** ✅\n- see /a/b/c/app.ts:12" } });
    assert.equal(r1.isError, false);
    assert.equal(r1.content[0].text, "Stub transcript from the server.");
    assert.match(text(r1), /voice-mcp note: .*file paths/);
    assert.match(text(r1), /voice-mcp timing: spoke [\d.]+ s · listened [\d.]+ s \(user talked [\d.]+ s\) · transcribed [\d.]+ s/);
    const r2 = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Anything else?" } });
    assert.equal(r2.content[0].text, "Stub transcript from the server.");

    const log = sb.readLog();
    assert.match(log, /speak "Done. all green. see app.ts."/);
    assert.equal(log.match(/whisper-server start/g)?.length, 1, "the warm server is started once and reused");
    assert.equal(log.match(/whisper-server inference/g)?.length, 2);
    assert.doesNotMatch(log, /whisper-cli/);
  } finally {
    await client.close();
  }
});

test("whisper-cli fallback, with the recording trimmed to the answer", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ VOICE_MCP_WHISPER_SERVER: "0" }));
  try {
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Ready?" } });
    assert.equal(r.content[0].text, "Stub transcript from the CLI.");
    // Stub audio: 1 s noise, 1.5 s speech, 0.6 s pause, 1.2 s speech → ~3.3 s of speech + 2 × 0.3 s padding.
    const seconds = Number(sb.readLog().match(/whisper-cli wav=([\d.]+)s/)[1]);
    assert.ok(seconds > 3.5 && seconds < 4.3, `trimmed wav is ${seconds}s`);
  } finally {
    await client.close();
  }
});

for (const [scenario, expect] of [
  ["silent", { isError: false, match: /No speech detected/ }],
  ["zero", { isError: true, match: /microphone access is blocked/ }],
  ["cough", { isError: false, match: /Stub transcript/ }],
]) {
  test(`listening scenario: ${scenario}`, async () => {
    const sb = sandbox();
    fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
    // Short start timeout keeps the test fast; the cough scenario's answer starts at ~3.2 s.
    const { client } = await connect(sb.env({ STUB_SCENARIO: scenario, VOICE_MCP_START_TIMEOUT_SECONDS: scenario === "cough" ? "5" : "3" }));
    try {
      const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Hello?" } });
      assert.equal(!!r.isError, expect.isError);
      assert.match(text(r), expect.match);
    } finally {
      await client.close();
    }
  });
}

test("talking past listen_seconds is flagged as possibly cut off", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "long" }));
  try {
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Go on.", listen_seconds: 3 } });
    assert.match(text(r), /may be cut off/);
  } finally {
    await client.close();
  }
});

test("setup: check, install only what's missing (with consent), reuse the model, never redo", async () => {
  const sb = sandbox({ installed: false });
  const existing = fakeModel(path.join(sb.dir, "elsewhere")); // the model already exists somewhere else
  const models = path.join(sb.home, ".cache", "mac-voice-mcp", "models");
  mkdirSync(models, { recursive: true });
  writeFileSync(path.join(models, "ggml-silero-v5.1.2.bin"), Buffer.alloc(885_098)); // so is the silence filter
  const { client } = await connect(sb.env({ VOICE_MCP_MODEL_SEARCH_PATHS: path.dirname(existing) }));
  try {
    // Before setup, speaking points Claude at voice_setup.
    const early = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "hi" } });
    assert.equal(early.isError, true);
    assert.match(text(early), /voice_setup/);

    // Check only: nothing is installed.
    const check = text(await client.callTool({ name: "voice_setup", arguments: {} }));
    assert.match(check, /NOT READY/);
    assert.match(check, /✘ Recorder: .*brew install sox/);
    assert.match(check, /✘ Speech-to-text: .*brew install whisper-cpp/);
    assert.match(check, /✔ Speech model: .*reused/);
    assert.match(check, /ask the user whether to brew install sox whisper-cpp\./);
    assert.doesNotMatch(sb.readLog(), /brew install/);

    // With consent: exactly one brew call for exactly the missing formulae; no model download.
    const installed = text(await client.callTool({ name: "voice_setup", arguments: { install: true } }));
    assert.match(installed, /READY/);
    assert.match(installed, /Installed with Homebrew: sox, whisper-cpp/);
    assert.match(sb.readLog(), /^brew install sox whisper-cpp auto_update=1$/m);

    const link = path.join(sb.home, ".cache", "mac-voice-mcp", "models", "ggml-tiny.en.bin");
    assert.ok(lstatSync(link).isSymbolicLink(), "existing model is symlinked, not downloaded");
    assert.equal(readlinkSync(link), existing);

    // Running setup again changes nothing.
    const again = text(await client.callTool({ name: "voice_setup", arguments: { install: true } }));
    assert.match(again, /Nothing to install/);
    assert.equal(sb.readLog().match(/^brew /gm).length, 1);

    // And now it talks.
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Set up. Say something." } });
    assert.equal(r.content[0].text, "Stub transcript from the server.");
  } finally {
    await client.close();
  }
});

test("the warm whisper-server never outlives the MCP server, even on a hard kill", { skip: process.platform === "win32" }, async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const pidFile = path.join(sb.dir, "server.pid");
  const { client, transport } = await connect(sb.env({ STUB_PID_FILE: pidFile }));
  await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "hi" } });
  const serverPid = Number(readFileSync(pidFile, "utf8"));
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.ok(alive(serverPid), "whisper-server is running");

  process.kill(transport.pid, "SIGKILL"); // no chance to clean up
  const deadline = Date.now() + 5000;
  while (alive(serverPid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.ok(!alive(serverPid), "whisper-server exits when its parent dies");
  await client.close().catch(() => {});
});

test("setup reuses a whisper.cpp built from source that isn't on PATH", async () => {
  const sb = sandbox({ installed: false });
  const buildDir = path.join(sb.home, "whisper.cpp", "build", "bin");
  mkdirSync(buildDir, { recursive: true });
  for (const bin of ["whisper-cli", "whisper-server"]) symlinkSync(path.join(FIXTURES, "installable", bin), path.join(buildDir, bin));
  symlinkSync(path.join(FIXTURES, "installable", "rec"), path.join(sb.dir, "brew-bin", "rec")); // SoX already installed
  fakeModel(path.join(sb.home, "whisper.cpp", "models")); // …and its model
  const { client } = await connect(sb.env());
  try {
    const check = text(await client.callTool({ name: "voice_setup", arguments: {} }));
    assert.match(check, /— READY/);
    assert.ok(check.includes(`Speech-to-text: whisper.cpp — whisper-cli (${buildDir}`), check);
    assert.match(check, /fast mode via whisper-server/);
    assert.match(check, /Speech model: .*reused/);
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "hi" } });
    assert.equal(r.content[0].text, "Stub transcript from the server.");
    assert.doesNotMatch(sb.readLog(), /^brew /m);
  } finally {
    await client.close();
  }
});

test("settings with shell characters reach whisper-server literally (its orphan-guard shell never parses them)", async () => {
  const sb = sandbox();
  const pwned = path.join(sb.dir, "pwned");
  const prompt = `$(touch ${pwned}) \`touch ${pwned}\`; touch ${pwned} && echo "double" 'single' | cat > ${pwned} *`;
  const model = fakeModel(path.join(sb.dir, `models $(touch ${pwned}) ;`));
  const { client } = await connect(sb.env({ VOICE_MCP_WHISPER_PROMPT: prompt, VOICE_MCP_WHISPER_MODEL_PATH: model }));
  try {
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "hi" } });
    assert.equal(r.content[0].text, "Stub transcript from the server.");
    const start = sb.readLog().split("\n").find((l) => l.startsWith("whisper-server start "));
    assert.ok(start?.includes(`-m ${model} `), start);
    assert.ok(start?.endsWith(`--prompt ${prompt}`), start);
    assert.equal(existsSync(pwned), false, "nothing in the settings ran as a command");
  } finally {
    await client.close();
  }
});

// --- One voice turn at a time across sessions, and speaking without listening ----------------

/** The kinds of audio events in the stub log, in order: speak / rec / transcribe. */
const audioEvents = (log) =>
  log
    .split("\n")
    .map((l) => (l.startsWith("speak ") ? "speak" : l.startsWith("rec -") ? "rec" : /whisper-server inference/.test(l) ? "transcribe" : null))
    .filter(Boolean);

test("two sessions on one Mac take turns at the mic instead of talking over each other", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const a = await connect(sb.env());
  const b = await connect(sb.env());
  try {
    const [ra, rb] = await Promise.all([
      a.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "From session A." } }),
      b.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "From session B." } }),
    ]);
    assert.equal(ra.isError, false);
    assert.equal(rb.isError, false);
    assert.deepEqual(audioEvents(sb.readLog()), ["speak", "rec", "transcribe", "speak", "rec", "transcribe"]);
    // The lock is let go once each turn's recorder has really exited, which can be just after the result.
    const lock = path.join(sb.home, ".cache", "mac-voice-mcp", "mic.lock");
    assert.ok(await waitFor(() => !existsSync(lock), 3000), "the lock is released after the turns");
  } finally {
    await a.client.close();
    await b.client.close();
  }
});

test("a lock left behind by a crashed session is taken over", async () => {
  const sb = sandbox();
  const cache = path.join(sb.home, ".cache", "mac-voice-mcp");
  fakeModel(path.join(cache, "models"));
  writeFileSync(path.join(cache, "mic.lock"), JSON.stringify({ pid: 2 ** 22 + 12345, since: Date.now() })); // no such process
  const { client } = await connect(sb.env({ VOICE_MCP_LOCK_WAIT_SECONDS: "2" }));
  try {
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Hello?" } });
    assert.equal(r.isError, false);
    assert.equal(r.content[0].text, "Stub transcript from the server.");
  } finally {
    await client.close();
  }
});

test("a session that keeps the mic busy makes the next one give up with a clear message", async () => {
  const sb = sandbox();
  const cache = path.join(sb.home, ".cache", "mac-voice-mcp");
  fakeModel(path.join(cache, "models"));
  writeFileSync(path.join(cache, "mic.lock"), JSON.stringify({ pid: process.pid, since: Date.now() })); // alive: this test runner
  const { client } = await connect(sb.env({ VOICE_MCP_LOCK_WAIT_SECONDS: "1", VOICE_MCP_PHASE_FILE: "1" }));
  try {
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Hello?" } });
    assert.equal(r.isError, true);
    assert.match(text(r), /Another voice session on this Mac/);
    assert.deepEqual(audioEvents(sb.readLog()), [], "nothing was spoken or recorded");
    assert.ok(!existsSync(path.join(cache, "voice-mode", "phase.json")), "no stale 'waiting' left for the band");
  } finally {
    await client.close();
  }
});

test("listen: false speaks without opening the mic, and needs no speech-to-text setup", async () => {
  const sb = sandbox({ installed: false }); // no recorder, no whisper, no model
  const { client } = await connect(sb.env());
  try {
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Voice mode is off. Talk soon!", listen: false } });
    assert.equal(r.isError, false);
    assert.match(r.content[0].text, /microphone was not opened/);
    assert.ok(await waitFor(() => audioEvents(sb.readLog()).length > 0));
    assert.deepEqual(audioEvents(sb.readLog()), ["speak"]);
  } finally {
    await client.close();
  }
});

// --- Recorder: SoX preferred, ffmpeg only as a fallback that follows the chosen input -------------

test("setup notices tools installed outside it (e.g. brew install sox in a terminal) without a restart", async () => {
  const sb = sandbox({ installed: false });
  for (const bin of ["whisper-cli", "whisper-server"]) symlinkSync(path.join(FIXTURES, "installable", bin), path.join(sb.dir, "brew-bin", bin));
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env());
  try {
    assert.match(text(await client.callTool({ name: "voice_setup", arguments: {} })), /✘ Recorder/);
    symlinkSync(path.join(FIXTURES, "installable", "rec"), path.join(sb.dir, "brew-bin", "rec")); // installed by hand
    const again = text(await client.callTool({ name: "voice_setup", arguments: {} }));
    assert.match(again, /✔ Recorder: SoX/);
    assert.match(again, /READY/);
  } finally {
    await client.close();
  }
});

/** A stub ffmpeg that logs its arguments and streams the stub recorder's audio (STUB_SCENARIO). */
function addFfmpegStub(sb) {
  const file = path.join(sb.dir, "brew-bin", "ffmpeg");
  writeFileSync(
    file,
    [
      "#!/usr/bin/env node",
      'require("fs").appendFileSync(process.env.STUB_LOG, `ffmpeg ${process.argv.slice(2).join(" ")}\\n`);',
      `require(${JSON.stringify(path.join(FIXTURES, "installable", "rec"))});`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
}

test("ffmpeg-only Macs: setup recommends SoX, installs it with consent, and ffmpeg follows the default input", { skip: process.platform !== "darwin" && "the ffmpeg fallback is macOS-only" }, async () => {
  const sb = sandbox({ installed: false });
  for (const bin of ["whisper-cli", "whisper-server"]) symlinkSync(path.join(FIXTURES, "installable", bin), path.join(sb.dir, "brew-bin", bin));
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  addFfmpegStub(sb);
  const { client } = await connect(sb.env({ VOICE_MCP_RECORDER: "auto" }));
  try {
    const check = text(await client.callTool({ name: "voice_setup", arguments: {} }));
    assert.match(check, /READY/);
    assert.match(check, /• Recorder: ffmpeg .*fallback.*→ brew install sox/);
    assert.match(check, /Recommended: ask the user whether to brew install sox/);

    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Hi" } });
    assert.equal(r.isError, false);
    assert.match(sb.readLog(), /^ffmpeg .*-f avfoundation -i :default /m, "records from the system's chosen input, not device 0");

    const installed = text(await client.callTool({ name: "voice_setup", arguments: { install: true } }));
    assert.match(sb.readLog(), /^brew install sox auto_update=1$/m);
    assert.match(installed, /✔ Recorder: SoX/);
  } finally {
    await client.close();
  }
});

test("silence through ffmpeg blames the device and suggests SoX, not just permissions", { skip: process.platform !== "darwin" && "the ffmpeg fallback is macOS-only" }, async () => {
  const sb = sandbox({ installed: false });
  for (const bin of ["whisper-cli", "whisper-server"]) symlinkSync(path.join(FIXTURES, "installable", bin), path.join(sb.dir, "brew-bin", bin));
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  addFfmpegStub(sb);
  const { client } = await connect(sb.env({ VOICE_MCP_RECORDER: "auto", STUB_SCENARIO: "zero", VOICE_MCP_START_TIMEOUT_SECONDS: "3" }));
  try {
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Hello?" } });
    assert.equal(r.isError, true);
    assert.match(text(r), /^The microphone returned pure digital silence\. voice-mcp is recording with ffmpeg/);
    assert.match(text(r), /brew install sox/);
  } finally {
    await client.close();
  }
});

// --- The optional Kokoro voice (a fake kokoro-js stands in for the real ~330 MB install) ---------

/** Put the fake kokoro-js where installKokoro would put the real one. */
function fakeKokoro(sb, { model = true } = {}) {
  const dir = path.join(sb.home, ".cache", "mac-voice-mcp", "kokoro");
  mkdirSync(path.join(dir, "node_modules", "kokoro-js"), { recursive: true });
  writeFileSync(path.join(dir, "node_modules", "kokoro-js", "package.json"), '{"name":"kokoro-js","version":"1.2.1"}\n');
  writeFileSync(path.join(dir, "entry.mjs"), readFileSync(path.join(FIXTURES, "kokoro", "entry.mjs")));
  if (model) {
    const onnx = path.join(dir, "models", "onnx-community", "Kokoro-82M-v1.0-ONNX", "onnx");
    mkdirSync(onnx, { recursive: true });
    writeFileSync(path.join(onnx, "model.onnx"), "fake");
  }
  return dir;
}

const lines = (log, prefix) => log.split("\n").filter((l) => l.startsWith(prefix));

/**
 * A spoken update (listen: false) returns after a short wait. A problem found within that wait is
 * in its own result, a later one in the next result, and on a busy CI runner either can happen.
 * So: speak, wait until the speaker is quiet (voice_setup waits for it), keep the log as it is then,
 * and read the next result too. `notes` is both results' text; `log` excludes the follow-up.
 */
async function spokenUpdate(sb, client, text_to_speak) {
  const result = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak, listen: false } });
  await client.callTool({ name: "voice_setup", arguments: {} });
  const log = sb.readLog();
  const next = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Okay.", listen: false } });
  return { result, notes: `${text(result)}\n${text(next)}`, log };
}

test("Kokoro, once installed, speaks sentence by sentence through play, kept warm between turns", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  fakeKokoro(sb);
  const { client } = await connect(sb.env({ VOICE_MCP_KOKORO_VOICE: "bf_emma" }));
  try {
    const r1 = await client.callTool({
      name: "speak_and_listen",
      arguments: { text_to_speak: "The build passed and all tests are green. I updated package.json too. Should I open the pull request now?" },
    });
    assert.equal(r1.content[0].text, "Stub transcript from the server.");
    assert.match(text(r1), /voice-mcp timing: spoke [\d.]+ s \(Kokoro, first sound after [\d.]+ s, voice loaded\) · listened/);
    const r2 = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Anything else?" } });
    assert.match(text(r2), /\(Kokoro, first sound after [\d.]+ s\) · listened/, "warm: no load the second time");

    const log = sb.readLog();
    assert.equal(lines(log, "kokoro-load").length, 1, "the model is loaded once and reused");
    assert.match(log, /kokoro-load onnx-community\/Kokoro-82M-v1.0-ONNX dtype=fp32 download=false cache=true/, "never downloads while speaking");
    assert.deepEqual(lines(log, "kokoro-generate"), [
      'kokoro-generate "The build passed and all tests are green." voice=bf_emma speed=1',
      'kokoro-generate "I updated package dot jay-son too. Should I open the pull request now?" voice=bf_emma speed=1',
      'kokoro-generate "Anything else?" voice=bf_emma speed=1',
    ]);
    const plays = lines(log, "play ");
    assert.equal(plays.length, 2, "one gapless player per turn");
    assert.match(plays[0], /^play -q -t raw -r 24000 -e signed-integer -b 16 -c 1 - bytes=\d+$/);
    assert.ok(Number(plays[0].split("bytes=")[1]) > 24000 * 2 * 4, "the turn's audio all reached the player");
    assert.equal(lines(log, "speak ").length, 0, "the built-in voice wasn't used");
  } finally {
    await client.close();
  }
});

test("a broken Kokoro falls back to the built-in voice, and says so once", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  fakeKokoro(sb);
  const { client } = await connect(sb.env({ FAKE_KOKORO: "broken-load" }));
  try {
    const r1 = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Hello there." } });
    assert.equal(r1.isError, false);
    assert.equal(r1.content[0].text, "Stub transcript from the server.");
    assert.match(text(r1), /voice-mcp note: the Kokoro voice didn't work \(fake load failure\), so the built-in voice spoke instead/);
    const r2 = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Still there?" } });
    assert.doesNotMatch(text(r2), /Kokoro voice didn't work/, "not repeated every turn");
    assert.deepEqual(lines(sb.readLog(), "speak ").map((l) => l.replace(/ voice=.*/, "")), ['speak "Hello there."', 'speak "Still there?"']);
  } finally {
    await client.close();
  }
});

test("if Kokoro fails partway, the built-in voice says only what wasn't said yet", async () => {
  const sb = sandbox();
  fakeKokoro(sb);
  const { client } = await connect(sb.env({ FAKE_KOKORO: "broken-generate" }));
  try {
    const { result, notes, log } = await spokenUpdate(sb, client, "The first sentence is spoken by Kokoro. The second one is not.");
    assert.equal(result.isError, false);
    assert.match(notes, /fake generate failure/);
    assert.equal(lines(log, "kokoro-generate").length, 2);
    assert.deepEqual(lines(log, "speak ").map((l) => l.replace(/ voice=.*/, "")), ['speak "The second one is not."']);
  } finally {
    await client.close();
  }
});

test("a stuck Kokoro worker is reset after a timeout and the built-in voice finishes the text", async () => {
  const sb = sandbox();
  fakeKokoro(sb);
  const { client } = await connect(sb.env({ FAKE_KOKORO: "hang-generate", VOICE_MCP_KOKORO_STALL_SECONDS: "0.5" }));
  try {
    const { result, notes, log } = await spokenUpdate(sb, client, "The first sentence is spoken by Kokoro. The second one hangs.");
    assert.equal(result.isError, false);
    assert.match(notes, /stopped answering/);
    assert.equal(lines(log, "kokoro-generate").length, 2);
    assert.deepEqual(lines(log, "speak ").map((l) => l.replace(/ voice=.*/, "")), ['speak "The second one hangs."']);
  } finally {
    await client.close();
  }
});

test("VOICE_MCP_TTS=say keeps the built-in voice even with Kokoro installed; an unknown Kokoro voice falls back to af_heart", async () => {
  const sb = sandbox();
  fakeKokoro(sb);
  let c = await connect(sb.env({ VOICE_MCP_TTS: "say" }));
  try {
    await c.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Built in.", listen: false } });
    assert.doesNotMatch(sb.readLog(), /kokoro-/);
    assert.equal(lines(sb.readLog(), "speak ").length, 1);
  } finally {
    await c.client.close();
  }
  c = await connect(sb.env({ VOICE_MCP_KOKORO_VOICE: "zz_nobody" }));
  try {
    await c.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Kokoro.", listen: false } });
    assert.match(sb.readLog(), /kokoro-generate "Kokoro." voice=af_heart/);
  } finally {
    await c.client.close();
  }
});

test("setup: Kokoro is offered only when asked for, and an installed one is reported", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  let c = await connect(sb.env());
  try {
    const plain = text(await c.client.callTool({ name: "voice_setup", arguments: {} }));
    assert.doesNotMatch(plain, /Kokoro voice:/, "not pushed on anyone who didn't ask");
  } finally {
    await c.client.close();
  }
  c = await connect(sb.env({ VOICE_MCP_TTS: "kokoro" }));
  try {
    const asked = text(await c.client.callTool({ name: "voice_setup", arguments: {} }));
    assert.match(asked, /setup — READY/);
    assert.match(asked, /• Kokoro voice: VOICE_MCP_TTS=kokoro, but it isn't installed/);
    assert.match(asked, /ask the user whether to install the Kokoro voice .*call voice_setup with kokoro=true/);
    // Until it's installed, speaking still works with the built-in voice.
    const before = lines(sb.readLog(), "speak ").length;
    const { notes, log } = await spokenUpdate(sb, c.client, "Still talking.");
    assert.match(notes, /Kokoro voice didn't work \(the Kokoro voice isn't installed/);
    assert.equal(lines(log, "speak ").length - before, 1);
  } finally {
    await c.client.close();
  }
  fakeKokoro(sb);
  c = await connect(sb.env());
  try {
    const installed = text(await c.client.callTool({ name: "voice_setup", arguments: {} }));
    assert.match(installed, /✔ Kokoro voice: Kokoro af_heart \(fp32\)/);
  } finally {
    await c.client.close();
  }
});

// --- The default whisper hint ---------------------------------------------------------------------

test("whisper gets the developer hint by default in English; none turns it off; your own replaces it", async () => {
  const cases = [
    [{}, /--prompt npm, JSON, TypeScript, git, main, rebase, pull request, CI, macOS\.$/],
    [{ VOICE_MCP_WHISPER_PROMPT: "none" }, null],
    [{ VOICE_MCP_WHISPER_PROMPT: "Priya, Postgres" }, /--prompt Priya, Postgres/],
    [{ VOICE_MCP_WHISPER_MODEL: "tiny", VOICE_MCP_LANGUAGE: "th" }, null], // English hint only for English
  ];
  for (const [env, expected] of cases) {
    const sb = sandbox();
    fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"), env.VOICE_MCP_WHISPER_MODEL ? "ggml-tiny.bin" : undefined);
    const { client } = await connect(sb.env(env));
    try {
      await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Ready?" } });
      const start = sb.readLog().split("\n").find((l) => l.startsWith("whisper-server start"));
      assert.ok(start, JSON.stringify(env));
      if (expected) assert.match(start, expected, JSON.stringify(env));
      else assert.doesNotMatch(start, /--prompt/, JSON.stringify(env));
    } finally {
      await client.close();
    }
  }
});

test("whisper skips silence with the Silero VAD only when its model is in the cache and whisper knows --vad, warm server and CLI alike", async () => {
  const cases = [
    { vad: null, flags: false },
    { vad: 885_098, flags: true },
    { vad: 1_000, flags: false, why: "a truncated model makes whisper abort" },
    { vad: 885_098, flags: false, env: { STUB_NO_VAD: "1" }, why: "a whisper.cpp from before VAD exits on --vad" },
  ];
  for (const server of ["1", "0"]) {
    for (const { vad, flags, env, why } of cases) {
      const sb = sandbox();
      const models = path.join(sb.home, ".cache", "mac-voice-mcp", "models");
      fakeModel(models);
      const vadFile = path.join(models, "ggml-silero-v5.1.2.bin");
      if (vad) writeFileSync(vadFile, Buffer.alloc(vad));
      const { client } = await connect(sb.env({ VOICE_MCP_WHISPER_SERVER: server, ...env }));
      try {
        const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Ready?" } });
        assert.equal(r.content[0].text, `Stub transcript from the ${server === "1" ? "server" : "CLI"}.`, why);
        const start = sb.readLog().split("\n").find((l) => l.startsWith(server === "1" ? "whisper-server start" : "whisper-cli "));
        assert.ok(start, `server=${server}`);
        if (flags) assert.ok(start.includes(` --vad -vm ${vadFile} -vp 400 `), start);
        else assert.doesNotMatch(start, /--vad/, why);
      } finally {
        await client.close();
      }
    }
  }
});

test("a whisper-server that exits at start-up falls back to whisper-cli at once, not after the start-up deadline", { skip: process.platform === "win32" && "the orphan-guard shell is POSIX-only" }, async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ VOICE_MCP_WHISPER_SERVER_BIN: "/usr/bin/false" }));
  try {
    const started = Date.now();
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Ready?" } });
    assert.equal(r.content[0].text, "Stub transcript from the CLI.");
    assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
  } finally {
    await client.close();
  }
});

test("setup downloads the silence filter only with install=true, and keeps no file that fails its checksum", async () => {
  const { createServer } = await import("node:http");
  const requests = [];
  const mirror = createServer((req, res) => {
    requests.push(req.url);
    res.end("not the Silero model");
  });
  await new Promise((r) => mirror.listen(0, "127.0.0.1", r));
  const sb = sandbox();
  const models = path.join(sb.home, ".cache", "mac-voice-mcp", "models");
  fakeModel(models);
  const { client } = await connect(sb.env({ VOICE_MCP_MODEL_BASE_URL: `http://127.0.0.1:${mirror.address().port}` }));
  try {
    const check = text(await client.callTool({ name: "voice_setup", arguments: {} }));
    assert.match(check, /— READY/);
    assert.match(check, /^• Silence filter: Silero VAD stops whisper inventing words in silence/m);
    assert.match(check, /ask the user whether to download the silence filter \(under 1 MB\).*call voice_setup with install=true\./);
    assert.deepEqual(requests, [], "nothing downloaded without consent");

    const installed = text(await client.callTool({ name: "voice_setup", arguments: { install: true } }));
    assert.deepEqual(requests, ["/ggml-silero-v5.1.2.bin"]);
    assert.match(installed, /Downloading the silence filter failed: .* is not the expected file \(20 bytes, sha256 /);
    assert.deepEqual(readdirSync(models), ["ggml-tiny.en.bin"], "no model and no partial file left behind");
  } finally {
    await client.close();
    mirror.close();
  }
});

test("a sound with no words (whisper says [gunshot] for a cough) is reported as no speech, not as the user's answer", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_TRANSCRIPT: "[gunshot]" }));
  try {
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Ready?" } });
    assert.equal(r.isError, false);
    assert.match(r.content[0].text, /^\(No speech detected — the microphone picked up a sound but no words/);
  } finally {
    await client.close();
  }
});

// --- Talking to Claude while it works ---------------------------------------------------------

const voiceModeDir = (sb) => path.join(sb.home, ".cache", "mac-voice-mcp", "voice-mode");
/** What the plugin hook does right after a spoken answer: mark this session as listening. */
const markListening = (sb) => {
  mkdirSync(voiceModeDir(sb), { recursive: true });
  writeFileSync(path.join(voiceModeDir(sb), "listening.state"), JSON.stringify({ session: "s1", at: Date.now() }));
};
/** What the server left in every window's mailbox. */
const inboxTexts = (sb) => {
  const dir = path.join(voiceModeDir(sb), "sessions");
  const boxes = existsSync(dir) ? readdirSync(dir).map((s) => path.join(dir, s, "inbox")).filter((d) => existsSync(d)) : [];
  return boxes.flatMap((box) => readdirSync(box).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(path.join(box, f), "utf8")).text));
};
/** What the plugin hook does after call start in `session`'s window: name it in call.json. */
const bindCall = (sb, session = "s1") =>
  hook(
    { session_id: session, hook_event_name: "PostToolUse", tool_name: "mcp__plugin_mac-voice-mcp_voice-mcp__call", tool_input: { action: "start" }, tool_response: { content: [{ type: "text", text: "The call is on" }] } },
    { env: { VOICE_MCP_CACHE_DIR: path.join(sb.home, ".cache", "mac-voice-mcp") } },
  );
async function waitFor(check, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

test("while Claude works, 'Claude, …' is heard and left for the hook; the next voice turn passes it on", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_TRANSCRIPT: "Claude, use the other branch." }));
  try {
    const r1 = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    assert.equal(r1.content[0].text, "Claude, use the other branch.");
    markListening(sb); // the hook confirms voice mode
    assert.ok(await waitFor(() => inboxTexts(sb).length > 0), "the listener heard it");
    assert.equal(inboxTexts(sb)[0], "use the other branch.");

    // The hook didn't run here, so the next voice turn hands it over itself.
    const r2 = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "All done. Anything else?" } });
    assert.match(text(r2), /while you were working, the user said by voice: "use the other branch\."/);
  } finally {
    await client.close();
  }
});

test("talk that isn't for Claude is dropped, and without the plugin hook the mic isn't kept open", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  let c = await connect(sb.env({ STUB_TRANSCRIPT: "Can you pass the salt?" }));
  try {
    await c.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    markListening(sb);
    assert.ok(await waitFor(() => (sb.readLog().match(/^rec -/gm)?.length ?? 0) >= 3), "listening while Claude works");
    assert.deepEqual(inboxTexts(sb), [], "nothing kept");
  } finally {
    await c.client.close();
  }

  const sb2 = sandbox();
  fakeModel(path.join(sb2.home, ".cache", "mac-voice-mcp", "models"));
  c = await connect(sb2.env({ VOICE_MCP_WORK_LISTEN_CONFIRM_MS: "300" }));
  try {
    await c.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    await new Promise((r) => setTimeout(r, 1200)); // no hook marks voice mode (Claude Desktop, Cursor)
    assert.equal(sb2.readLog().match(/^rec -/gm)?.length, 1, "only the voice turn used the mic");
  } finally {
    await c.client.close();
  }
});

test("VOICE_MCP_LISTEN_WHILE_WORKING=0 never listens between turns", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ VOICE_MCP_LISTEN_WHILE_WORKING: "0" }));
  try {
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    markListening(sb);
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(sb.readLog().match(/^rec -/gm)?.length, 1);
  } finally {
    await client.close();
  }
});

test("typing closes the mic within a moment, even in the middle of waiting for speech", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  // After the voice turn the room is quiet: the listener would otherwise wait 15 s (at 10x speed, 1.5 s) for speech.
  const { client } = await connect(sb.env({ STUB_SCENARIO_LATER: "silent", VOICE_MCP_START_TIMEOUT_SECONDS: "60" }));
  try {
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    markListening(sb);
    assert.ok(await waitFor(() => (sb.readLog().match(/^rec -/gm)?.length ?? 0) >= 2), "listening while Claude works");
    const stoppedBefore = sb.readLog().match(/^rec stopped$/gm)?.length ?? 0;
    rmSync(path.join(voiceModeDir(sb), "listening.state")); // what the hook does when the user types
    const t = Date.now();
    assert.ok(await waitFor(() => (sb.readLog().match(/^rec stopped$/gm)?.length ?? 0) > stoppedBefore, 2000), "the recorder was stopped");
    assertQuick(t);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(sb.readLog().match(/^rec -/gm)?.length, 2, "and not started again");
  } finally {
    await client.close();
  }
});

test("a spoken update that doesn't wait for an answer keeps listening while Claude works", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO_LATER: "silent", VOICE_MCP_START_TIMEOUT_SECONDS: "60" }));
  const recs = () => sb.readLog().match(/^rec -/gm)?.length ?? 0;
  try {
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    markListening(sb);
    assert.ok(await waitFor(() => recs() >= 2), "listening while Claude works");
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Give me a few minutes.", listen: false } });
    assert.equal(r.isError, false);
    assert.equal(recs(), 2, "the update itself doesn't listen");
    markListening(sb); // the hook keeps this session marked after an update
    assert.ok(await waitFor(() => recs() >= 3), "listening again after the update");
  } finally {
    await client.close();
  }

  // An update when the mic wasn't open (a goodbye) doesn't open it.
  const sb2 = sandbox();
  fakeModel(path.join(sb2.home, ".cache", "mac-voice-mcp", "models"));
  const c = await connect(sb2.env({}));
  try {
    await c.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Bye!", listen: false } });
    markListening(sb2);
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(sb2.readLog().match(/^rec -/gm)?.length ?? 0, 0);
  } finally {
    await c.client.close();
  }
});

// --- Spoken updates don't hold Claude up --------------------------------------------------------

test("a spoken update returns at once, and the next turn waits for it to finish", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SAY_MS: "1500", VOICE_MCP_PHASE_FILE: "1" }));
  const phaseFile = path.join(voiceModeDir(sb), "phase.json");
  try {
    const t = Date.now();
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Give me a few minutes.", listen: false } });
    const took = Date.now() - t;
    assert.equal(r.isError, false);
    assert.match(r.content[0].text, /^\(Speaking in the background/);
    assert.ok(took < 1000, `returned after ${took} ms, while speaking takes 1500 ms`);
    assert.equal(JSON.parse(readFileSync(phaseFile, "utf8")).phase, "speaking", "still speaking after the call returned");

    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "All done. Anything else?" } });
    const log = sb.readLog().split("\n");
    const idx = (prefix) => log.findIndex((l) => l.startsWith(prefix));
    assert.ok(idx('speak-end "Give me a few minutes."') < idx('speak "All done. Anything else?"'), "one voice at a time");
    assert.ok(idx('speak-end "All done. Anything else?"') < idx("rec -"), "the mic opens after speaking");
    assert.ok(!existsSync(phaseFile), "cleared after the turn");
  } finally {
    await client.close();
  }
});

test("a spoken update that fails at once says so; one that fails later says so in the next result", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  let c = await connect(sb.env({ STUB_SAY_FAIL: "1" }));
  try {
    // Normally within the short wait, so in this result; on a busy machine, in the next one.
    const r = await c.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Give me a minute.", listen: false } });
    if (r.isError) assert.match(text(r), /^voice-mcp error: /);
    else {
      const next = await c.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Still there?", listen: false } });
      assert.match(text(next), /your last spoken update wasn't heard/);
    }
  } finally {
    await c.client.close();
  }

  const sb2 = sandbox();
  fakeModel(path.join(sb2.home, ".cache", "mac-voice-mcp", "models"));
  c = await connect(sb2.env({ STUB_SAY_FAIL: "1", STUB_SAY_MS: "800" }));
  try {
    const r1 = await c.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Give me a minute.", listen: false } });
    assert.equal(r1.isError, false, "still playing when the call returned");
    const r2 = await c.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Still there?", listen: false } });
    assert.match(text(r2), /your last spoken update wasn't heard/);
  } finally {
    await c.client.close();
  }
});

test("after a spoken update, listening while Claude works resumes only once the speaker is quiet", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO_LATER: "silent", VOICE_MCP_START_TIMEOUT_SECONDS: "60", STUB_SAY_MS: "1200" }));
  const recs = () => sb.readLog().match(/^rec -/gm)?.length ?? 0;
  try {
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    markListening(sb);
    assert.ok(await waitFor(() => recs() >= 2), "listening while Claude works");
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Give me a few minutes.", listen: false } });
    markListening(sb); // what the hook does after an update while listening
    assert.ok(await waitFor(() => recs() >= 3), "listening again");
    const log = sb.readLog().split("\n");
    const lastRec = log.map((l, i) => (l.startsWith("rec -") ? i : -1)).filter((i) => i >= 0).pop();
    assert.ok(log.findIndex((l) => l.startsWith('speak-end "Give me a few minutes."')) < lastRec, "not while speaking");
  } finally {
    await client.close();
  }
});

test("a mic lock left by a window that died doesn't stop listening while Claude works", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO_LATER: "silent", VOICE_MCP_START_TIMEOUT_SECONDS: "60" }));
  const recs = () => sb.readLog().match(/^rec -/gm)?.length ?? 0;
  try {
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    markListening(sb);
    assert.ok(await waitFor(() => recs() >= 2), "listening while Claude works");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(path.join(sb.home, ".cache", "mac-voice-mcp", "mic.lock"), JSON.stringify({ pid: dead, since: Date.now() }));
    const before = recs();
    // Two more listens (one may have started before the lock), about 3 s each: slow runners need longer than 8 s.
    assert.ok(await waitFor(() => recs() > before + 1, 20_000), "still listening");
  } finally {
    await client.close();
  }
});

// --- The built-in voice starts before the reply is ready ----------------------------------------

test("the built-in voice is started ahead of the next reply, so that reply only hands it the text", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env());
  const ttsLines = (kind) => sb.readLog().split("\n").filter((l) => l.startsWith(`tts-${kind} `)).map((l) => l.split(" ")[1]);
  try {
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    const before = ttsLines("start"); // what was running before the second reply was asked for
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "All done. Anything else?" } });
    assert.ok(await waitFor(() => ttsLines("start").length >= 3), "a fresh one waits after each reply");
    const [first, second] = ttsLines("input");
    assert.notEqual(second, first);
    assert.ok(before.includes(second), "the second reply used a voice started before it was asked for");
    assert.deepEqual(lines(sb.readLog(), "speak ").map((l) => l.replace(/ voice=.*/, "")), ['speak "Shall I start?"', 'speak "All done. Anything else?"']);
  } finally {
    await client.close();
  }
});

test("VOICE_MCP_VOICE_STANDBY=0 starts the voice only when there is something to say", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ VOICE_MCP_VOICE_STANDBY: "0" }));
  try {
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "All done. Anything else?" } });
    await new Promise((r) => setTimeout(r, 500));
    const count = (kind) => sb.readLog().split("\n").filter((l) => l.startsWith(`tts-${kind} `)).length;
    assert.equal(count("start"), 2);
    assert.equal(count("input"), 2);
  } finally {
    await client.close();
  }
});

// --- Typing stops a voice turn at once (the voice-buddy mod's stop signal) ---------------------

/** What the voice-buddy mod does at the user's first keystroke during a voice turn. */
const typeNow = (sb, at = Date.now()) => {
  mkdirSync(voiceModeDir(sb), { recursive: true });
  writeFileSync(path.join(voiceModeDir(sb), "stop"), JSON.stringify({ at }));
};

test("typing while voice-mcp listens stops listening at once and tells Claude to wait for the typed message", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  // Nobody answers: without the signal, this would wait the whole 15 s (1.5 s at the stub's 10x) for speech.
  const { client } = await connect(sb.env({ STUB_SCENARIO: "silent", VOICE_MCP_START_TIMEOUT_SECONDS: "60" }));
  try {
    const call = client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    assert.ok(await waitFor(() => /^rec -/m.test(sb.readLog())), "listening");
    const t = Date.now();
    typeNow(sb);
    const r = await call;
    assertQuick(t);
    assert.equal(r.isError, false);
    assert.match(r.content[0].text, /^\(The user started typing/);
    assert.ok(await waitFor(() => /^rec stopped$/m.test(sb.readLog()), 2000), "the recorder was stopped"); // a turn now returns before the recorder has exited
  } finally {
    await client.close();
  }
});

test("typing while voice-mcp speaks stops the voice too; a stop from before the turn is ignored", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SAY_MS: "3000" }));
  try {
    typeNow(sb, Date.now() - 5000); // an old keystroke, from an earlier turn
    const call = client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Here is a long answer." } });
    assert.ok(await waitFor(() => /^speak "Here is a long answer\."/m.test(sb.readLog())), "speaking");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(/^speak-end/m.test(sb.readLog()), false, "the old stop didn't cut it short");
    const t = Date.now();
    typeNow(sb);
    const r = await call;
    assertQuick(t);
    assert.match(r.content[0].text, /^\(The user started typing/);
    await new Promise((r) => setTimeout(r, 300));
    const log = sb.readLog();
    assert.equal(/^speak-end/m.test(log), false, "the voice was stopped mid-sentence");
    assert.equal(/^rec -/m.test(log), false, "and the mic never opened");
  } finally {
    await client.close();
  }
});

test("typing stops a spoken update playing in the background, and listening while Claude works", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO_LATER: "silent", VOICE_MCP_START_TIMEOUT_SECONDS: "60", STUB_SAY_MS: "3000" }));
  const recs = () => sb.readLog().match(/^rec -/gm)?.length ?? 0;
  try {
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } });
    markListening(sb);
    assert.ok(await waitFor(() => recs() >= 2), "listening while Claude works");
    typeNow(sb);
    assert.ok(await waitFor(() => (sb.readLog().match(/^rec stopped$/gm)?.length ?? 0) >= 1, 2000), "listening while working stopped");

    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Give me a few minutes.", listen: false } });
    await new Promise((r) => setTimeout(r, 200));
    const t = Date.now();
    typeNow(sb);
    // The next turn waits for the update to finish: with the voice stopped, that's at once.
    await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Okay.", listen: false } });
    assertQuick(t);
    assert.equal(/^speak-end "Give me a few minutes\."/m.test(sb.readLog()), false, "the update was stopped mid-sentence");
  } finally {
    await client.close();
  }
});

// --- The stdio protocol itself (src/mcp.ts) ------------------------------------------------------

test("progress notifications reach the client while a turn runs", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env());
  try {
    const messages = [];
    const r = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Ready?" } }, undefined, {
      onprogress: (p) => messages.push(p.message),
    });
    assert.equal(r.content[0].text, "Stub transcript from the server.");
    assert.ok(messages.includes("speaking") && messages.includes("listening"), `got ${JSON.stringify(messages)}`);
  } finally {
    await client.close();
  }
});

test("cancelling a call stops the recorder, and the next call works", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "silent", VOICE_MCP_START_TIMEOUT_SECONDS: "60" }));
  try {
    const controller = new AbortController();
    const call = client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Shall I start?" } }, undefined, { signal: controller.signal });
    assert.ok(await waitFor(() => /^rec -/m.test(sb.readLog())), "listening");
    controller.abort();
    await assert.rejects(call);
    assert.ok(await waitFor(() => /^rec stopped$/m.test(sb.readLog())), "the recorder was stopped");
    const r = await client.callTool({ name: "voice_setup", arguments: {} });
    assert.equal(!!r.isError, false, "the voice lock was released");
  } finally {
    await client.close();
  }
});

// --- A call: the mic stays open until the user hangs up ---------------------------------------

const callFile = (sb) => path.join(voiceModeDir(sb), "call.json");
const recs = (sb) => sb.readLog().match(/^rec -/gm)?.length ?? 0;

test("a call: one recorder throughout, listen hears the user, say returns at once, call end hangs up", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "call" }));
  try {
    const started = await client.callTool({ name: "call", arguments: { action: "start" } });
    assert.equal(started.isError, false);
    assert.match(text(started), /^The call is on: the microphone stays open until the user hangs up\./);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(callFile(sb), "utf8"))).sort(), ["duplex", "pid", "startedAt"], "recorder off: no switch for Voice Buddy");
    bindCall(sb);
    await new Promise((r) => setTimeout(r, 500));
    assert.doesNotMatch(sb.readLog(), /^speak /m, "call start speaks nothing: Claude greets, once, with say");
    assert.match(text(await client.callTool({ name: "call", arguments: { action: "start" } })), /A call is already on/);

    const heard = await client.callTool({ name: "listen", arguments: {} });
    assert.equal(heard.content[0].text, "Stub transcript from the server.");

    const t = Date.now();
    const said = await client.callTool({ name: "say", arguments: { text: "Working on it." } });
    assertQuick(t);
    assert.equal(said.isError, false);
    assert.match(sb.readLog(), /^speak "Working on it\."/m);
    // The second utterance was said while Claude worked: the next say or listen passes it on.
    assert.ok(await waitFor(() => inboxTexts(sb).length > 0 || /the user said by voice/.test(text(said))));
    const next = await client.callTool({ name: "say", arguments: { text: "Done." } });
    assert.match(`${text(said)}\n${text(next)}`, /the user said by voice: "Stub transcript from the server\."/);

    const onCall = await client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Hello?" } });
    assert.match(onCall.content[0].text, /^\(You're on a call with the user: speak with say/);
    assert.equal(recs(sb), 1, "one recorder for the whole call");

    const ended = await client.callTool({ name: "call", arguments: { action: "end" } });
    assert.match(text(ended), /^\(The call ended\./);
    assert.ok(await waitFor(() => /^rec stopped$/m.test(sb.readLog()), 1000), "the recorder stopped within a second");
    assert.ok(!existsSync(callFile(sb)), "call.json removed");
    assert.deepEqual(inboxTexts(sb), [], "nothing kept");
    assert.ok(!existsSync(path.join(sb.home, ".cache", "mac-voice-mcp", "mic.lock")), "the mic lock is released");
    const after = await client.callTool({ name: "listen", arguments: { wait_seconds: 1 } });
    assert.match(after.content[0].text, /^\(The call ended: Claude ended the call\. Don't call listen or say again/);
    assert.match(text(await client.callTool({ name: "say", arguments: { text: "Still there?" } })), /^\(The call ended: Claude ended the call/);
  } finally {
    await client.close();
  }
});

test("on a call, VOICE_MCP_CALL_THINKING_SOUND=1 plays a soft tick while Claude thinks, until it speaks; off by default", async () => {
  // The tick is a macOS system sound: elsewhere there is none.
  const ticks = (sb) => sb.readLog().match(/^afplay -v 0\.2 .*Tink\.aiff$/gm)?.length ?? 0;
  for (const [env, on] of [[{ VOICE_MCP_CALL_THINKING_SOUND: "1" }, process.platform === "darwin"], [{}, false]]) {
    const sb = sandbox();
    fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
    const { client } = await connect(sb.env({ STUB_SCENARIO: "call", ...env }));
    try {
      await client.callTool({ name: "call", arguments: { action: "start" } });
      assert.equal(ticks(sb), 0, "nothing said yet, nothing to think about");
      assert.equal((await client.callTool({ name: "listen", arguments: {} })).content[0].text, "Stub transcript from the server.");
      // Waited for, not timed: a slow CI Mac starts the stand-in sound player late.
      if (on) assert.ok(await waitFor(() => ticks(sb) >= 2), `about every 1.5 s, got ${ticks(sb)}`);
      else {
        await new Promise((r) => setTimeout(r, 3600));
        assert.equal(ticks(sb), 0, JSON.stringify(env));
      }
      await client.callTool({ name: "say", arguments: { text: "Done." } });
      await new Promise((r) => setTimeout(r, 800)); // a tick started just before Claude spoke may still be logging
      const before = ticks(sb);
      await new Promise((r) => setTimeout(r, 2000));
      assert.equal(ticks(sb), before, "Claude spoke: no more ticks");
    } finally {
      await client.close();
    }
  }
});

test("a permission prompt during a call (the plugin hook writes voice-mode/permission) is said out loud", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "silent" }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    writeFileSync(path.join(voiceModeDir(sb), "permission"), JSON.stringify({ at: Date.now() }));
    assert.ok(await waitFor(() => /^speak "Claude needs your OK on screen\."/m.test(sb.readLog()), 3000), "the notice was spoken");
    assert.ok(!existsSync(path.join(voiceModeDir(sb), "permission")), "once");
  } finally {
    await client.close();
  }
});

test("on headphones a call keeps the mic open while Claude speaks (full duplex); VOICE_MCP_CALL_DUPLEX overrides", async () => {
  // Headphone detection is macOS-only (system_profiler): elsewhere auto means speakers.
  const detected = process.platform === "darwin" ? "full" : "half";
  for (const [env, duplex] of [
    [{ STUB_HEADPHONES: "1" }, detected],
    [{ STUB_HEADPHONES: "1", VOICE_MCP_CALL_DUPLEX: "half" }, "half"],
    [{ VOICE_MCP_CALL_DUPLEX: "full" }, "full"],
  ]) {
    const sb = sandbox();
    fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
    const { client } = await connect(sb.env({ STUB_SCENARIO: "silent", ...env }));
    try {
      await client.callTool({ name: "call", arguments: { action: "start" } });
      assert.equal(JSON.parse(readFileSync(callFile(sb), "utf8")).duplex, duplex, JSON.stringify(env));
    } finally {
      await client.close();
    }
  }
});

test("a call with the flight recorder on: the log says who took the words, never what they were", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "call", VOICE_MCP_FLIGHT_RECORDER: "on" }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    bindCall(sb);
    assert.equal((await client.callTool({ name: "listen", arguments: {} })).content[0].text, "Stub transcript from the server.");
    await client.callTool({ name: "call", arguments: { action: "end" } });
  } finally {
    await client.close();
  }
  const flight = path.join(sb.home, ".cache", "mac-voice-mcp", "flight");
  const log = readdirSync(flight)
    .filter((n) => n.endsWith(".jsonl"))
    .map((n) => readFileSync(path.join(flight, n), "utf8"))
    .join("");
  assert.match(log, /"ev":"mail.take","pid":\d+,"by":"listen","count":1,/);
  assert.doesNotMatch(log, /Stub transcript/);
});

test("call end while the start still waits for the mic: the call never starts", async () => {
  const sb = sandbox();
  const cache = path.join(sb.home, ".cache", "mac-voice-mcp");
  fakeModel(path.join(cache, "models"));
  writeFileSync(path.join(cache, "mic.lock"), JSON.stringify({ pid: process.pid, since: Date.now() })); // another window has the mic
  const { client } = await connect(sb.env({ STUB_SCENARIO: "call", VOICE_MCP_LOCK_WAIT_SECONDS: "10" }));
  try {
    const starting = client.callTool({ name: "call", arguments: { action: "start" } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.match(text(await client.callTool({ name: "call", arguments: { action: "end" } })), /^\(The call ended\./);
    rmSync(path.join(cache, "mic.lock"), { force: true }); // the other window lets go
    assert.match(text(await starting), /^\(The call ended\./);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(!existsSync(callFile(sb)), "no call.json");
    assert.deepEqual(audioEvents(sb.readLog()), [], "nothing was spoken or recorded");
  } finally {
    await client.close();
  }
});

test("speech to text failing on a call is recorded, and the next thing heard tells Claude words were missed", async () => {
  const sb = sandbox();
  const cache = path.join(sb.home, ".cache", "mac-voice-mcp");
  fakeModel(path.join(cache, "models"));
  const failing = path.join(sb.home, "stt-fails");
  writeFileSync(failing, "");
  const { client } = await connect(sb.env({ STUB_SCENARIO: "call", STUB_STT_FAIL: failing }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    const report = path.join(cache, "last-stt-failure.json");
    assert.ok(await waitFor(() => existsSync(report)), "the failure is recorded");
    assert.match(JSON.parse(readFileSync(report, "utf8")).error, /model failed to load/);
    rmSync(failing);
    const heard = text(await client.callTool({ name: "listen", arguments: {} }));
    assert.match(heard, /^\(voice-mcp note: speech to text failed on .+ the user said just before this \(.*model failed to load.*\), so you may have missed words\./);
    assert.match(heard, /last-stt-failure\.json\.\) Stub transcript from the server\.$/);
    const next = text(await client.callTool({ name: "listen", arguments: { wait_seconds: 1 } }));
    assert.doesNotMatch(next, /voice-mcp note/, "told once");
  } finally {
    await client.close();
  }
});

test("the recorder failing mid-call ends the call, and the next listen says why", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "dies" }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    assert.ok(await waitFor(() => !existsSync(callFile(sb)), 5000), "call.json removed");
    assert.match(text(await client.callTool({ name: "listen", arguments: { wait_seconds: 1 } })), /^\(The call ended: voice-mcp lost the microphone/);
  } finally {
    await client.close();
  }
});

test("call.json disappearing (the session ended) makes the server hang up", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "call" }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    // As in real use, the session ends while the call is listening. Removed sooner, a slow CI Mac stops
    // the stand-in recorder before Node has even started it, so it can't log that it was stopped.
    assert.ok(await waitFor(() => /^rec -/m.test(sb.readLog())), "the recorder started");
    const t = Date.now();
    rmSync(callFile(sb));
    assert.ok(await waitFor(() => /^rec stopped$/m.test(sb.readLog())), "the recorder stopped");
    assertQuick(t, 2000); // the time limit is checked locally (CI runners stall)
    assert.match(text(await client.callTool({ name: "listen", arguments: { wait_seconds: 1 } })), /^\(The call ended: the session ended/);
  } finally {
    await client.close();
  }
});

test("call start speaks nothing; only Claude's first say is heard, and the rules tell Claude to greet once", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "silent" }));
  try {
    const started = await client.callTool({ name: "call", arguments: { action: "start" } });
    assert.match(text(started), /Greet the user once, in a few words, with say/);
    await new Promise((r) => setTimeout(r, 700));
    assert.doesNotMatch(sb.readLog(), /^speak /m, "nothing was spoken at call start");
    await client.callTool({ name: "say", arguments: { text: "Hi, I'm here." } });
    assert.ok(await waitFor(() => /^speak "Hi, I'm here\."/m.test(sb.readLog())), "Claude's greeting was the first speech");
    assert.equal(sb.readLog().match(/^speak /gm).length, 1, "and the only one");
  } finally {
    await client.close();
  }
});

test("while the call speaks, the mic is muted: what plays isn't transcribed back", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  withWorker(sb); // VOICE_MCP_AUDIO=process keeps the call off it
  // Claude's first say plays for 4 s, over both of the recorder's utterances (at about 0.5 s and 2.7 s).
  const { client } = await connect(sb.env({ STUB_SCENARIO: "call", STUB_SAY_MS: "4000" }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    await client.callTool({ name: "say", arguments: { text: "Hi there." } });
    assert.ok(await waitFor(() => /^speak-end "Hi there\."/m.test(sb.readLog()), 6000));
    assert.doesNotMatch(sb.readLog(), /whisper-server inference|whisper-cli wav/, "nothing was transcribed");
    assert.doesNotMatch(sb.readLog(), /^worker /m, "the worker never ran");
  } finally {
    await client.close();
  }
});

// --- Talking over Claude (full duplex, headphones) ---

const LONG_REPLY = "Here is a long answer about the build and the tests.";
/** The stub say process that speaks `said`, and when the rec stub started talking over it. */
const bargeIn = async (sb, said) => {
  assert.ok(await waitFor(() => /^rec speech-onset \d+$/m.test(sb.readLog()), 10_000), "the user talked over the reply");
  const log = sb.readLog();
  const pid = Number(log.split(`speak ${JSON.stringify(said)}`)[0].match(/^tts-input (\d+)$/gm).at(-1).split(" ")[1]);
  return { pid, onset: Number(log.match(/^rec speech-onset (\d+)$/m)[1]) };
};
/** "T" while stopped (paused), "" once it has exited. */
const stat = (pid) => spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
async function waitForStat(pid, check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check(stat(pid))) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

test("talking over Claude on headphones pauses it within 400 ms; real words drop the rest and reach Claude", { skip: process.platform === "win32" }, async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "bargein", VOICE_MCP_CALL_DUPLEX: "full", STUB_SAY_MS: "4000", STUB_TRANSCRIPT: "Wait, use the other file." }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    await client.callTool({ name: "say", arguments: { text: LONG_REPLY } });
    const { pid, onset } = await bargeIn(sb, LONG_REPLY);
    assert.ok(await waitForStat(pid, (s) => s.startsWith("T"), 2000), "the reply was paused");
    assertQuick(onset, 400);
    const heard = await client.callTool({ name: "listen", arguments: { wait_seconds: 5 } });
    // How much of the reply was heard is estimated from the time it played, so on a busy machine it can be a word or two more.
    assert.match(heard.content[0].text, /^\(You interrupted Claude after: '[^']+'\) Wait, use the other file\.$/);
    assert.ok(await waitForStat(pid, (s) => s === "", 3000), "the reply was stopped");
    assert.doesNotMatch(sb.readLog(), new RegExp(`^speak-end ${JSON.stringify(LONG_REPLY)}`, "m"), "the rest was never said");
  } finally {
    await client.close();
  }
});

test("a filler like 'mm-hmm' over Claude only pauses it: the reply resumes and finishes, and nothing reaches Claude", { skip: process.platform === "win32" }, async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "bargein", VOICE_MCP_CALL_DUPLEX: "full", STUB_SAY_MS: "4000", STUB_TRANSCRIPT: "Mm-hmm." }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    await client.callTool({ name: "say", arguments: { text: LONG_REPLY } });
    const { pid } = await bargeIn(sb, LONG_REPLY);
    assert.ok(await waitForStat(pid, (s) => s.startsWith("T"), 2000), "the reply was paused");
    const paused = Date.now();
    assert.ok(await waitForStat(pid, (s) => !s.startsWith("T"), 3000), "the reply resumed");
    assertQuick(paused, 2500);
    assert.ok(await waitFor(() => new RegExp(`^speak-end ${JSON.stringify(LONG_REPLY)}`, "m").test(sb.readLog()), 6000), "the reply finished");
    const nothing = await client.callTool({ name: "listen", arguments: { wait_seconds: 1 } });
    assert.equal(nothing.content[0].text, "(still on the call, nothing said) Call listen again to keep waiting, or say something.");
  } finally {
    await client.close();
  }
});

test("on speakers with VOICE_MCP_AUDIO=process (half duplex) talking over Claude doesn't pause it", { skip: process.platform === "win32" }, async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  withWorker(sb);
  const { client } = await connect(sb.env({ STUB_SCENARIO: "bargein", STUB_SAY_MS: "4000", STUB_TRANSCRIPT: "Wait, use the other file." }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    await client.callTool({ name: "say", arguments: { text: LONG_REPLY } });
    const { pid } = await bargeIn(sb, LONG_REPLY);
    assert.equal(await waitForStat(pid, (s) => s.startsWith("T"), 1000), false, "never paused");
    assert.ok(await waitFor(() => new RegExp(`^speak-end ${JSON.stringify(LONG_REPLY)}`, "m").test(sb.readLog()), 6000), "the reply finished");
    assert.doesNotMatch(sb.readLog(), /whisper-server inference/, "the mic was muted, so nothing was transcribed");
    assert.doesNotMatch(sb.readLog(), /^worker /m, "the worker never ran");
  } finally {
    await client.close();
  }
});

test("Voice Buddy's hand-off: a call's words land only in the holding window's mailbox, and a claim there takes them once", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "call" }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    bindCall(sb);
    const inbox = path.join(voiceModeDir(sb), "sessions", "s1", "inbox");
    assert.ok(await waitFor(() => inboxTexts(sb).length > 0), "the first utterance waits in s1's mailbox");
    const [name] = readdirSync(inbox).filter((n) => n.endsWith(".json"));
    renameSync(path.join(inbox, name), path.join(inbox, `${name}.buddy-claim`));
    assert.deepEqual(inboxTexts(sb), [], "claimed words left the mailbox, so the hook can't hand them over again");
    rmSync(path.join(inbox, `${name}.buddy-claim`));
    assert.ok(await waitFor(() => inboxTexts(sb).length > 0, 6000), "the next utterance lands in the same mailbox");
    assert.deepEqual(readdirSync(path.join(voiceModeDir(sb), "sessions")), ["s1"], "no other window has a mailbox");
  } finally {
    await client.close();
  }
});

test("saying 'hang up' ends the call: recorder stopped within a second, nothing said, nothing left behind", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "call", STUB_TRANSCRIPT: "Hang up." }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    assert.ok(await waitFor(() => /whisper-server inference/.test(sb.readLog())), "heard something");
    const t = Date.now();
    assert.ok(await waitFor(() => /^rec stopped$/m.test(sb.readLog()), 1500), "the recorder stopped");
    assertQuick(t, 1000);
    assert.ok(await waitFor(() => !existsSync(callFile(sb))), "call.json removed");
    assert.deepEqual(inboxTexts(sb), [], "the hang-up itself is not kept");
    assert.doesNotMatch(sb.readLog().split("rec stopped")[1], /^speak /m, "nothing is said after hanging up");
    const r = await client.callTool({ name: "listen", arguments: { wait_seconds: 1 } });
    assert.match(r.content[0].text, /^\(The call ended: the user hung up\./);
  } finally {
    await client.close();
  }
});

test("silence never ends a call before the idle limit; after it the call ends by itself", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  // 3 s: past two of the 15-second (1.5 s at the stub's speed) windows a voice turn would give up after.
  const { client } = await connect(sb.env({ STUB_SCENARIO: "silent", VOICE_MCP_CALL_IDLE_MINUTES: "0.05" }));
  try {
    const t0 = Date.now();
    await client.callTool({ name: "call", arguments: { action: "start" } });
    const t = Date.now();
    const nothing = await client.callTool({ name: "listen", arguments: { wait_seconds: 1 } });
    assert.equal(nothing.content[0].text, "(still on the call, nothing said) Call listen again to keep waiting, or say something.");
    assert.ok(Date.now() - t >= 1000, "waited the whole second");
    await new Promise((r) => setTimeout(r, Math.max(0, t0 + 2000 - Date.now())));
    assert.ok(existsSync(callFile(sb)), "still on the call after 2 s of silence");
    assert.doesNotMatch(sb.readLog(), /^rec stopped$/m);
    assert.ok(await waitFor(() => /^rec stopped$/m.test(sb.readLog()), 3000), "ended after the idle limit");
    assert.ok(await waitFor(() => !existsSync(callFile(sb))), "call.json removed");
    assert.deepEqual(inboxTexts(sb), []);
    const r = await client.callTool({ name: "listen", arguments: { wait_seconds: 1 } });
    assert.match(r.content[0].text, /^\(The call ended: nobody said anything for 0 minutes\./);
  } finally {
    await client.close();
  }
});

test("another window's voice turn during a call gives up at once, saying the user is on a call", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const a = await connect(sb.env({ STUB_SCENARIO: "silent" }));
  const b = await connect(sb.env({ STUB_SCENARIO: "silent" }));
  try {
    await a.client.callTool({ name: "call", arguments: { action: "start" } });
    const t = Date.now();
    const r = await b.client.callTool({ name: "speak_and_listen", arguments: { text_to_speak: "Hello?" } });
    assertQuick(t);
    assert.equal(r.isError, true);
    assert.match(text(r), /^The user is on a call in another window/);
    assert.equal(sb.readLog().match(/^speak /gm)?.length ?? 0, 0, "nothing was spoken: the call says no greeting");
  } finally {
    await a.client.close();
    await b.client.close();
  }
});

test("raw JSON-RPC: version negotiation, errors, notifications, bad arguments", async () => {
  const sb = sandbox();
  const child = spawn(process.execPath, [ENTRY], { env: sb.env(), stdio: ["pipe", "pipe", "ignore"] });
  const replies = [];
  let buffer = "";
  child.stdout.on("data", (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      replies.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
    }
  });
  const send = (m) => child.stdin.write((typeof m === "string" ? m : JSON.stringify({ jsonrpc: "2.0", ...m })) + "\r\n");
  const reply = async (id) => {
    assert.ok(await waitFor(() => replies.some((r) => r.id === id)), `reply ${id}`);
    return replies.find((r) => r.id === id);
  };
  try {
    const init = (id, protocolVersion) => send({ id, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "raw", version: "0" } } });
    init(1, "2024-11-05");
    assert.equal((await reply(1)).result.protocolVersion, "2024-11-05", "a known version is kept");
    init(2, "1999-01-01");
    assert.equal((await reply(2)).result.protocolVersion, "2025-11-25", "an unknown one gets the newest");
    send({ method: "notifications/initialized" });
    send("{not json");
    assert.equal((await reply(null)).error.code, -32700);
    send({ id: "s", method: "resources/list" });
    assert.equal((await reply("s")).error.code, -32601);
    send({ id: 3, method: "tools/call", params: { name: "speak_and_listen", arguments: { text_to_speak: "" } } });
    const bad = await reply(3);
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /text_to_speak/);
    send({ id: 4, method: "prompts/get", params: { name: "voice_mode", arguments: { task: "  fix the build " } } });
    assert.match((await reply(4)).result.messages[0].content.text, /fix the build/);
    send({ id: 5, method: "ping" });
    assert.deepEqual((await reply(5)).result, {});
    assert.equal(replies.length, 7, "notifications get no reply");
  } finally {
    child.kill();
  }
});

test("muting a call: the mic hears nothing until unmuted, and the call's end clears the mute", async () => {
  const sb = sandbox();
  fakeModel(path.join(sb.home, ".cache", "mac-voice-mcp", "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "talk" }));
  const mute = path.join(voiceModeDir(sb), "mute");
  const talk = async () => {
    writeFileSync(`${sb.log}.talk`, "");
    assert.ok(await waitFor(() => !existsSync(`${sb.log}.talk`)), "the stub started talking");
  };
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    writeFileSync(mute, "");
    await new Promise((r) => setTimeout(r, 600)); // the call checks for the mute file every 250 ms
    await talk();
    const muted = await client.callTool({ name: "listen", arguments: { wait_seconds: 2 } });
    assert.match(muted.content[0].text, /^\(still on the call, nothing said\)/);
    assert.doesNotMatch(sb.readLog(), /whisper-server inference/, "nothing said while muted was transcribed");

    rmSync(mute);
    await new Promise((r) => setTimeout(r, 600));
    await talk();
    const heard = await client.callTool({ name: "listen", arguments: { wait_seconds: 5 } });
    assert.equal(heard.content[0].text, "Stub transcript from the server.");

    writeFileSync(mute, "");
    await client.callTool({ name: "call", arguments: { action: "end" } });
    assert.ok(!existsSync(mute), "the next call doesn't start muted");
  } finally {
    await client.close();
  }
});

// --- The floating call bubble (a stub stands in for the one swiftc builds) -------------------------

const SWIFT = path.join(FIXTURES, "swift");
const cacheDir = (sb) => path.join(sb.home, ".cache", "mac-voice-mcp");
const bubbleBin = (sb) => path.join(cacheDir(sb), "bin", "call-bubble");
const bubblePid = (sb) => path.join(voiceModeDir(sb), "bubble.pid");
const sourceHash = () => createHash("sha256").update(readFileSync(path.join(ROOT, "native", "call-bubble.swift"))).digest("hex");
const bubbleLog = (sb) => sb.readLog().split("\n").filter((l) => /^(bubble |swiftc )/.test(l));
const withSwiftc = (sb, extra = {}) => sb.env({ PATH: `${SWIFT}${path.delimiter}${sb.env().PATH}`, ...extra });

/** As if setup had built it: the stub bubble, and the hash of the source it was built from. */
function builtBubble(sb, hash = sourceHash()) {
  mkdirSync(path.dirname(bubbleBin(sb)), { recursive: true });
  copyFileSync(path.join(SWIFT, "call-bubble"), bubbleBin(sb));
  writeFileSync(`${bubbleBin(sb)}.hash`, hash);
}

/** Start a call on a fresh server and wait until its recorder runs. */
async function callOn(sb, env) {
  fakeModel(path.join(cacheDir(sb), "models"));
  const c = await connect(env);
  await c.client.callTool({ name: "call", arguments: { action: "start" } });
  assert.ok(await waitFor(() => /^rec -/m.test(sb.readLog())), "the call is on");
  return c;
}

test("the call bubble starts with a call, one per Mac, and stops at the call's end and at shutdown", { skip: process.platform === "win32" }, async () => {
  const sb = sandbox();
  builtBubble(sb);
  const { client } = await callOn(sb, sb.env({ STUB_SCENARIO: "silent" }));
  try {
    assert.ok(await waitFor(() => bubbleLog(sb).length === 1, 1000), "started within a second");
    assert.deepEqual(bubbleLog(sb), [`bubble start ${cacheDir(sb)}`], "told where voice-mode is");
    assert.match(readFileSync(bubblePid(sb), "utf8"), /^\d+$/);
    await client.callTool({ name: "call", arguments: { action: "start" } });
    await client.callTool({ name: "call", arguments: { action: "end" } });
    assert.ok(await waitFor(() => bubbleLog(sb).includes("bubble stopped"), 1000), "stopped within a second of the end");
    assert.ok(!existsSync(bubblePid(sb)), "bubble.pid removed");

    await client.callTool({ name: "call", arguments: { action: "start" } });
    assert.ok(await waitFor(() => bubbleLog(sb).length === 3), "a new call shows it again");
  } finally {
    await client.close();
  }
  assert.ok(await waitFor(() => bubbleLog(sb).length === 4), "shutdown stopped it");
  assert.deepEqual(bubbleLog(sb), [`bubble start ${cacheDir(sb)}`, "bubble stopped", `bubble start ${cacheDir(sb)}`, "bubble stopped"]);
});

test("starting a call in another window moves it there: same start time, the bubble replaced in place, the old window told", { skip: process.platform === "win32" }, async () => {
  const sb = sandbox();
  builtBubble(sb);
  const a = await callOn(sb, sb.env({ STUB_SCENARIO: "silent" }));
  const b = await connect(sb.env({ STUB_SCENARIO: "silent" }));
  try {
    bindCall(sb, "s1");
    const before = JSON.parse(readFileSync(callFile(sb), "utf8"));
    assert.ok(await waitFor(() => bubbleLog(sb).length === 1, 1000));

    const started = await b.client.callTool({ name: "call", arguments: { action: "start" } });
    assert.equal(started.isError, false, text(started));
    const after = JSON.parse(readFileSync(callFile(sb), "utf8"));
    assert.notEqual(after.pid, before.pid, "the new window's server holds the call");
    assert.equal(after.startedAt, before.startedAt, "the call's clock carries on");
    assert.equal(after.session, undefined, "no window named yet: the new window's hook names itself");
    assert.ok(await waitFor(() => bubbleLog(sb).length === 3, 3000), "the new bubble opened, then the old one went");
    assert.deepEqual(bubbleLog(sb), [`bubble start ${cacheDir(sb)}`, `bubble start ${cacheDir(sb)}`, "bubble stopped"], "opened before the old one went: no gap");

    assert.match(text(await a.client.callTool({ name: "listen", arguments: { wait_seconds: 1 } })), /^\(The call ended: the user moved the call to another window\./);
    bindCall(sb, "s2");
    assert.equal(JSON.parse(readFileSync(callFile(sb), "utf8")).session, "s2");
  } finally {
    await b.client.close();
    await a.client.close();
  }
});

test("a move nobody takes: the old window lets go of the call file within ten seconds", { skip: process.platform === "win32" }, async () => {
  const sb = sandbox();
  const a = await callOn(sb, sb.env({ STUB_SCENARIO: "silent" }));
  try {
    bindCall(sb, "s1");
    const before = JSON.parse(readFileSync(callFile(sb), "utf8"));
    writeFileSync(callFile(sb), JSON.stringify({ ...before, movingTo: process.pid })); // a window that asks, then gives up
    assert.match(text(await a.client.callTool({ name: "listen", arguments: { wait_seconds: 2 } })), /moved the call to another window/);
    assert.deepEqual(JSON.parse(readFileSync(callFile(sb), "utf8")), { pid: before.pid, startedAt: before.startedAt, movingTo: process.pid }, "still named, for the bubble");
    assert.ok(await waitFor(() => !existsSync(callFile(sb)), 12_000), "removed once nobody took it");
  } finally {
    await a.client.close();
  }
});

test("no call bubble when it isn't built, VOICE_MCP_CALL_BUBBLE=0, or another server's is already up", { skip: process.platform === "win32" }, async () => {
  for (const [why, prepare, extra] of [
    ["not built", () => {}, {}],
    ["turned off", (sb) => builtBubble(sb), { VOICE_MCP_CALL_BUBBLE: "0" }],
    ["already running", (sb) => (builtBubble(sb), mkdirSync(voiceModeDir(sb), { recursive: true }), writeFileSync(bubblePid(sb), String(process.pid))), {}],
  ]) {
    const sb = sandbox();
    prepare(sb);
    const { client } = await callOn(sb, sb.env({ STUB_SCENARIO: "silent", ...extra }));
    try {
      await new Promise((r) => setTimeout(r, 500));
      await client.callTool({ name: "call", arguments: { action: "end" } });
      assert.deepEqual(bubbleLog(sb), [], why);
    } finally {
      await client.close();
    }
  }
});

test("a new version of the bubble's source rebuilds once at call start, then shows", { skip: process.platform === "win32" }, async () => {
  const sb = sandbox();
  builtBubble(sb, "an older source");
  const { client } = await callOn(sb, withSwiftc(sb, { STUB_SCENARIO: "silent" }));
  try {
    assert.ok(await waitFor(() => bubbleLog(sb).length === 2), "rebuilt and started");
    assert.match(bubbleLog(sb)[0], /^swiftc -O \S+native\/call-bubble\.swift -o \S+call-bubble\.\d+\.tmp$/);
    assert.equal(bubbleLog(sb)[1], `bubble start ${cacheDir(sb)}`);
    assert.equal(readFileSync(`${bubbleBin(sb)}.hash`, "utf8"), sourceHash());
    await client.callTool({ name: "call", arguments: { action: "end" } });
    await client.callTool({ name: "call", arguments: { action: "start" } });
    assert.ok(await waitFor(() => bubbleLog(sb).length === 4));
    assert.equal(bubbleLog(sb).filter((l) => l.startsWith("swiftc")).length, 1, "built once");
  } finally {
    await client.close();
  }
});

test("setup offers the call bubble on a Mac with swiftc, and builds it only with bubble=true", { skip: process.platform !== "darwin" && "the bubble is macOS-only" }, async () => {
  const sb = sandbox();
  fakeModel(path.join(cacheDir(sb), "models"));
  const { client } = await connect(withSwiftc(sb));
  try {
    const check = text(await client.callTool({ name: "voice_setup", arguments: {} }));
    assert.match(check, /setup — READY/);
    assert.match(check, /^• Call bubble: a floating call window; built on this Mac in about 10 s$/m);
    assert.match(check, /ask the user whether to build the call bubble.*call voice_setup with bubble=true/);
    assert.deepEqual(bubbleLog(sb), [], "nothing built without consent");

    const built = text(await client.callTool({ name: "voice_setup", arguments: { bubble: true } }));
    assert.match(built, /^✔ Call bubble: a floating call window, built on this Mac$/m);
    assert.match(built, /Built the call bubble on this Mac in \d+ s\./);
    assert.equal(readFileSync(`${bubbleBin(sb)}.hash`, "utf8"), sourceHash());
    assert.doesNotMatch(built, /build the call bubble/, "not offered again");
  } finally {
    await client.close();
  }
});

test("setup recommends the audio worker by default (not with VOICE_MCP_AUDIO=process), without it READY, and builds it only with install=true", { skip: (process.platform !== "darwin" || Number(os.release().split(".")[0]) < 24) && "the worker needs macOS 15" }, async () => {
  const sb = sandbox();
  fakeModel(path.join(cacheDir(sb), "models"));
  const swiftcRuns = () => sb.readLog().split("\n").filter((l) => /^swiftc .*audio-worker/.test(l)).length;
  let c = await connect(withSwiftc(sb));
  try {
    assert.doesNotMatch(text(await c.client.callTool({ name: "voice_setup", arguments: {} })), /Audio worker|audio worker/, "opted out");
  } finally {
    await c.client.close();
  }
  c = await connect(withSwiftc(sb, { VOICE_MCP_AUDIO: undefined }));
  try {
    const check = text(await c.client.callTool({ name: "voice_setup", arguments: {} }));
    assert.match(check, /^voice-mcp setup — READY$/m);
    assert.match(check, /^• Audio worker: lets the user talk over Claude on the Mac's own speakers during a call; built on this Mac in about 10 s$/m);
    assert.match(check, /Recommended: ask the user whether to build the audio worker, .* Only if they agree, call voice_setup with install=true\./);
    assert.equal(swiftcRuns(), 0, "nothing built without consent");
    const built = text(await c.client.callTool({ name: "voice_setup", arguments: { install: true } }));
    assert.match(built, /^✔ Audio worker: echo-cancelled calls on the Mac's own speakers, built on this Mac$/m);
    assert.match(built, /Built the audio worker on this Mac in \d+ s\./);
    assert.equal(swiftcRuns(), 1);
  } finally {
    await c.client.close();
  }
});

// --- The live transcript on the call bubble (docs/specs/live-transcript.md) ----------------------------

const bubbleStdin = (sb) => {
  try {
    return readFileSync(`${sb.log}.bubble-stdin`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const inferences = (sb) => (sb.readLog().match(/whisper-server inference/g) ?? []).length;
/** Every file under the cache folder, and this server's temp folders, so a run can be compared with another. */
function filesOnDisk(sb) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p.replace(sb.home, "~"));
    }
  };
  walk(path.join(sb.home, ".cache"));
  for (const n of readdirSync(os.tmpdir()).filter((n) => /^voice-mcp-(call|stt)-/.test(n))) out.push(`tmp/${n.replace(/-[A-Za-z0-9]{6}$/, "")}`);
  return out.filter((f) => !/\/levels$/.test(f)).sort();
}

/** One call with the stub bubble: the user talks once; returns what the bubble got and what Claude heard. */
async function talkOnce(env = {}, { built = true } = {}) {
  const sb = sandbox();
  if (built) builtBubble(sb);
  fakeModel(path.join(cacheDir(sb), "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "talk", STUB_TRANSCRIPT: "Move the retry into the upload function.", ...env }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    if (built) assert.ok(await waitFor(() => bubbleLog(sb).length === 1, 2000), "bubble started");
    await new Promise((r) => setTimeout(r, 600));
    writeFileSync(`${sb.log}.talk`, "");
    assert.ok(await waitFor(() => !existsSync(`${sb.log}.talk`)), "the stub started talking");
    const heard = await client.callTool({ name: "listen", arguments: { wait_seconds: 6 } });
    await new Promise((r) => setTimeout(r, 300));
    return { sb, heard: heard.content[0].text, lines: bubbleStdin(sb), files: filesOnDisk(sb), inferences: inferences(sb) };
  } finally {
    await client.close();
  }
}

test("live transcript: partials, then one final, reach the bubble's stdin in order; Claude only gets the final", { skip: process.platform === "win32" }, async () => {
  const r = await talkOnce({ VOICE_MCP_LIVE_TRANSCRIPT_MS: "400" });
  assert.equal(r.heard, "Move the retry into the upload function.");
  const types = r.lines.map((l) => l.type).filter((t) => t !== "clear");
  assert.ok(types.length >= 2, `a partial and a final: ${types}`);
  assert.ok(types.slice(0, -1).every((t) => t === "partial") && types.at(-1) === "final", `partials first, then the final: ${types}`);
  assert.equal(types.filter((t) => t === "final").length, 1);
  assert.equal(r.lines.find((l) => l.type === "final").text, "Move the retry into the upload function.");
  assert.doesNotMatch(r.sb.readLog(), /Move the retry/, "no words in the log");
});

test("live transcript: nothing new on disk, and a cough shows nothing", { skip: process.platform === "win32" }, async () => {
  const off = await talkOnce({ VOICE_MCP_LIVE_TRANSCRIPT: "0" });
  const on = await talkOnce({ VOICE_MCP_LIVE_TRANSCRIPT_MS: "400" });
  assert.deepEqual(on.files, off.files, "the same files with the transcript on or off");
  assert.ok(on.files.every((f) => !/transcript|partial/i.test(f)));

  const sb = sandbox();
  builtBubble(sb);
  fakeModel(path.join(cacheDir(sb), "models"));
  const { client } = await connect(sb.env({ STUB_SCENARIO: "cough-only", VOICE_MCP_LIVE_TRANSCRIPT_MS: "400" }));
  try {
    await client.callTool({ name: "call", arguments: { action: "start" } });
    await client.callTool({ name: "listen", arguments: { wait_seconds: 3 } });
    assert.deepEqual(bubbleStdin(sb).filter((l) => l.type !== "clear"), [], "a cough produces no partial and no final");
  } finally {
    await client.close();
  }
});

test("live transcript: off, no bubble, or no whisper-server means no partial requests", { skip: process.platform === "win32" }, async () => {
  const off = await talkOnce({ VOICE_MCP_LIVE_TRANSCRIPT: "0" });
  assert.equal(off.inferences, 1, "only the final was transcribed");
  assert.deepEqual(off.lines, []);

  const noBubble = await talkOnce({ VOICE_MCP_LIVE_TRANSCRIPT_MS: "400" }, { built: false });
  assert.equal(noBubble.inferences, 1, "no bubble, no partials");

  const noServer = await talkOnce({ VOICE_MCP_LIVE_TRANSCRIPT_MS: "400", VOICE_MCP_WHISPER_SERVER: "0" });
  assert.doesNotMatch(noServer.sb.readLog(), /whisper-server/, "the CLI fallback is never used for partials");
  assert.deepEqual(noServer.lines.filter((l) => l.type === "partial"), []);
  assert.equal(noServer.lines.filter((l) => l.type === "final").length, 1, "the final still shows");

  const on = await talkOnce({ VOICE_MCP_LIVE_TRANSCRIPT_MS: "400" });
  assert.ok(on.inferences > 1, "with it on there are partial requests");
});
