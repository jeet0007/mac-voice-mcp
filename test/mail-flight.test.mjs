// Where a call's words went, in the flight recorder: where each was posted and who took each batch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.VOICE_MCP_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), "voice-mail-flight-"));
const DIR = path.join(process.env.VOICE_MCP_CACHE_DIR, "voice-mode");
const FLIGHT = path.join(process.env.VOICE_MCP_CACHE_DIR, "flight");
const { CallMail, post, take } = await import("../dist/mail/mailroom.js");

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

function fresh(mode) {
  rmSync(FLIGHT, { recursive: true, force: true });
  rmSync(DIR, { recursive: true, force: true });
  process.env.VOICE_MCP_FLIGHT_RECORDER = mode;
}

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

test("recorder off: nothing is logged and no flight folder is made", () => {
  fresh("off");
  const mail = new CallMail();
  mail.poll(S1);
  mail.post(WORDS, T + 10);
  post(WORDS, S1, T + 20);
  take("say", S1, T + 30);
  mail.close();
  assert.equal(existsSync(FLIGHT), false);
});
