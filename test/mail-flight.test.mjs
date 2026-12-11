// Where a call's words went, in the flight recorder: the broker's steps, who took each batch, Voice Buddy's steps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.VOICE_MCP_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), "voice-mail-flight-"));
const DIR = path.join(process.env.VOICE_MCP_CACHE_DIR, "voice-mode");
const FLIGHT = path.join(process.env.VOICE_MCP_CACHE_DIR, "flight");
const { CallMail, post, take } = await import("../dist/mail/mailroom.js");
const { buddyFile } = await import("../hooks/voice-files.mjs");

const T = Date.now();
const WORDS = "use the other branch";
const S1 = "0b7e2c1a-4f3d-4e5a-9b8c-1d2e3f4a5b6c";

function lines() {
  if (!existsSync(FLIGHT)) return [];
  return readdirSync(FLIGHT)
    .filter((n) => n.endsWith(".jsonl"))
    .flatMap((n) => readFileSync(path.join(FLIGHT, n), "utf8").split("\n").filter(Boolean));
}
const rows = () => lines().map((l) => JSON.parse(l)).map(({ t, pid, ...row }) => row);

function buddy(session, report) {
  mkdirSync(path.dirname(buddyFile(DIR, session)), { recursive: true });
  writeFileSync(buddyFile(DIR, session), JSON.stringify({ epoch: T, seq: 1, turn: "idle", taking: null, done: 0, outcome: null, ...report }));
}

function fresh(mode) {
  rmSync(FLIGHT, { recursive: true, force: true });
  rmSync(DIR, { recursive: true, force: true });
  process.env.VOICE_MCP_FLIGHT_RECORDER = mode;
}

test("recorder on: a grant is logged as a mail.effect with its window, and no line holds the words", () => {
  fresh("on");
  const mail = new CallMail(T, () => {});
  buddy(S1, {});
  mail.poll(S1, T);
  mail.post(WORDS, T + 10);
  mail.poll(S1, T + 250);
  mail.poll(S1, T + 500); // nothing changed: not logged
  mail.close();
  const report = { "report.epoch": T, "report.seq": 1, "report.turn": "idle", "report.taking": null, "report.done": 0, "report.outcome": null };
  assert.deepEqual(rows(), [
    { ev: "mail.event", at: T, type: "polled", holder: S1, waiting: false, ...report },
    { ev: "mail.effect", type: "address", to: S1 },
    { ev: "mail.event", at: T + 10, type: "posted" },
    { ev: "mail.effect", type: "address", to: S1 },
    { ev: "mail.effect", type: "grant", n: 1, to: S1 },
    { ev: "mail.event", at: T + 10, type: "granted", n: 1, count: 1 },
    { ev: "mail.event", at: T + 250, type: "polled", holder: S1, waiting: false, ...report },
  ]);
  assert.equal(lines().filter((l) => l.includes("other branch")).length, 0);
});

test("recorder on: each batch taken in this server says who took it, how many and how old", () => {
  fresh("on");
  post(WORDS, null, T);
  post("and skip the slow tests", S1, T + 100);
  assert.equal(take("say", S1, T + 1000).length, 2);
  assert.equal(take("listen", S1, T + 1100).length, 0, "an empty take is not logged");
  assert.deepEqual(rows(), [
    { ev: "mail.post", to: null },
    { ev: "mail.post", to: S1 },
    { ev: "mail.take", by: "say", count: 2, oldestMs: 1000, stale: 0 },
  ]);
  assert.equal(lines().filter((l) => l.includes("branch") || l.includes("slow")).length, 0);
});

test("recorder on: a window id that isn't a session id is dropped, so no words can pass as one", () => {
  fresh("on");
  post(WORDS, "hello", T);
  take("listen", "hello", T);
  assert.deepEqual(rows(), [{ ev: "mail.post" }, { ev: "mail.take", by: "listen", count: 1, oldestMs: 0, stale: 0 }]);
});

test("recorder on: Voice Buddy's traced steps are logged once, through the same allowlist", () => {
  fresh("on");
  const mail = new CallMail(T, () => {});
  const log = [
    { seq: 1, event: { type: "seen", owner: "mine", epoch: T, grant: 1 }, effects: [{ type: "report", seq: 1, turn: "idle", taking: 1, done: 0, outcome: null }, { type: "confirm", n: 1 }] },
    { seq: 1, event: { type: "settled", outcome: WORDS, [WORDS]: 1 }, effects: [{ type: "submit", text: WORDS }] },
  ];
  buddy(S1, { seq: 1, taking: 1, log });
  mail.poll(S1, T);
  mail.poll(S1, T + 250);
  const buddyRows = rows().filter((r) => r.ev.startsWith("buddy."));
  assert.deepEqual(buddyRows, [
    { ev: "buddy.event", type: "seen", owner: "mine", epoch: T, grant: 1, seq: 1 },
    { ev: "buddy.effect", type: "report", seq: 1, turn: "idle", taking: 1, done: 0, outcome: null },
    { ev: "buddy.effect", type: "confirm", n: 1 },
    { ev: "buddy.event", type: "settled", seq: 1 },
    { ev: "buddy.effect", type: "submit" },
  ]);
  buddy(S1, { seq: 2, log: [...log, { seq: 2, event: { type: "turn.start", subagent: false }, effects: [] }] });
  mail.poll(S1, T + 500);
  assert.deepEqual(
    rows().filter((r) => r.ev === "buddy.event").map((r) => r.type),
    ["seen", "settled", "turn.start"],
    "only the new step",
  );
  assert.equal(lines().filter((l) => l.includes("branch")).length, 0);
  mail.close();
});

test("recorder on: a step numbered past any safe integer is dropped and later steps still log", () => {
  fresh("on");
  const mail = new CallMail(T, () => {});
  buddy(S1, { seq: 1, log: [{ seq: "HUGE", event: { type: "turn.start", subagent: false }, effects: [] }] });
  writeFileSync(buddyFile(DIR, S1), readFileSync(buddyFile(DIR, S1), "utf8").replace('"HUGE"', "1e999")); // JSON.parse reads it as Infinity
  mail.poll(S1, T);
  buddy(S1, { seq: 2, log: [{ seq: 2, event: { type: "turn.complete", subagent: false }, effects: [] }] });
  mail.poll(S1, T + 250);
  assert.deepEqual(rows().filter((r) => r.ev === "buddy.event").map((r) => r.type), ["turn.complete"]);
  mail.close();
});

test("recorder off: nothing is logged, no flight folder is made, and Voice Buddy's log is not read", () => {
  fresh("off");
  const mail = new CallMail(T, () => {});
  buddy(S1, { log: [{ seq: 1, event: { type: "seen" }, effects: [] }] });
  mail.poll(S1, T);
  mail.post(WORDS, T + 10);
  post(WORDS, S1, T + 20);
  take("say", S1, T + 30);
  mail.close();
  assert.equal(existsSync(FLIGHT), false);
});

test("Voice Buddy's report outcomes and the server's allowlist name the same values", async () => {
  const { MAIL_EVENT_STRINGS } = await import("../dist/mail/types.js");
  const { EFFECT_STRINGS } = await import("../hooks/buddy-delivery.mjs");
  assert.deepEqual([...EFFECT_STRINGS.report.outcome].sort(), [...MAIL_EVENT_STRINGS.polled.report.outcome].sort());
});
