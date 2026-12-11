// Talking to Claude while it works: which speech counts, and the mailbox the plugin hook reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.VOICE_MCP_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), "voice-work-"));
const { parseInterjection, interjectionNote } = await import("../dist/worklisten.js");
const { post, take, MAX_CHARS } = await import("../dist/mail/mailroom.js");
const { mailbox, mailInbox } = await import("../hooks/voice-files.mjs");
const DIR = path.join(process.env.VOICE_MCP_CACHE_DIR, "voice-mode");
const { takeInterjections, interjectionReason, STOP_REASON } = await import("../hooks/voice-mode-lib.mjs");

test("only speech that starts with Claude's name is for Claude", () => {
  assert.equal(parseInterjection("Claude, use the other branch."), "use the other branch.");
  assert.equal(parseInterjection("Hey Claude, stop for a second"), "stop for a second");
  assert.equal(parseInterjection("Okay, Claude. Skip the tests."), "Skip the tests.");
  assert.equal(parseInterjection("Clyde, wait"), "wait"); // a common mishearing
  assert.equal(parseInterjection("Cloud, run it again."), "run it again.");
  assert.equal(parseInterjection("Claude?"), "", "just the name: they want to talk");
  // Not addressed to Claude.
  assert.equal(parseInterjection("I told Claude about it yesterday."), null);
  assert.equal(parseInterjection("Cloud deployment failed again."), null);
  assert.equal(parseInterjection("Can you pass the salt?"), null);
  assert.equal(parseInterjection(""), null);
});

test("a window's mailbox hands over what was said to it, oldest first, once; stale entries are dropped", () => {
  const now = Date.now();
  post("use the other branch", "s1", now - 2000);
  post("and skip the slow tests", "s1", now - 1000);
  post("something from long ago", "s1", now - 60 * 60_000);
  assert.deepEqual(take("listen", "s1", now).map((e) => e.text), ["use the other branch", "and skip the slow tests"]);
  assert.deepEqual(take("listen", "s1", now), [], "taken once");
  assert.match(interjectionNote([{ text: "use main", at: now }, { text: "", at: now }]), /the user said by voice: "use main", then \(only your name/);
  assert.equal(interjectionNote([]), null);
});

test("words for no window named yet stay with this server: its own take gets them, in the order said; no hook does", () => {
  const now = Date.now();
  post("held here", null, now - 500);
  post("in the mailbox", "s1", now - 1000);
  assert.deepEqual(takeInterjections(DIR, "s1"), ["in the mailbox"]);
  post("in the mailbox", "s1", now - 1000);
  assert.deepEqual(take("listen", "s1", now).map((e) => e.text), ["in the mailbox", "held here"]);
});

test("the hook takes only its own session's mailbox", () => {
  post("use the other branch", "s2");
  assert.deepEqual(takeInterjections(DIR, "s1"), [], "another session's words");
  assert.deepEqual(takeInterjections(DIR, "s2"), ["use the other branch"]);
  assert.match(interjectionReason(["use main"]), /While you were working, the user said by voice: "use main"/);
});

test("what the model reads about words said while it worked, word for word", () => {
  assert.equal(
    interjectionReason(["use main", ""]),
    'While you were working, the user said by voice: "use main", then (only your name: they want to talk). ' +
      "Take it into account now: adjust what you're doing if it changes the plan. " +
      "Briefly acknowledge it by voice at your next natural pause (speak_and_listen), not in a separate turn right away unless they asked a question.",
  );
  assert.match(interjectionReason(["stop"], { call: true }), /at your next natural pause \(say\), not/);
  assert.equal(
    interjectionNote([{ text: "use main", at: 1 }]),
    'voice-mcp note: while you were working, the user said by voice: "use main". Take it into account in this reply.',
  );
  assert.equal(
    STOP_REASON,
    "You're in a voice conversation with the user, and they may be away from the screen. " +
      "Reply by calling speak_and_listen, not with a text-only message. " +
      "If the conversation is over (the user said stop, or you're done), say a short goodbye with " +
      "speak_and_listen and listen: false. That ends voice mode.",
  );
});

test("a mailbox is private to this account, and a runaway transcript is cut short", () => {
  mkdirSync(mailInbox(DIR, "s3"), { recursive: true });
  for (const dir of [mailbox(DIR, "s3"), mailInbox(DIR, "s3")]) chmodSync(dir, 0o755); // as the mod's write may leave it
  post("x".repeat(5000), "s3");
  assert.equal(statSync(mailbox(DIR, "s3")).mode & 0o777, 0o700);
  assert.equal(statSync(mailInbox(DIR, "s3")).mode & 0o777, 0o700);
  const [name] = readdirSync(mailInbox(DIR, "s3"));
  assert.equal(statSync(path.join(mailInbox(DIR, "s3"), name)).mode & 0o777, 0o600);
  const [entry] = take("listen", "s3");
  assert.equal(entry.text, `${"x".repeat(MAX_CHARS)}…`);
});

test("a stop carries its session: ours and unmarked stops are honoured, another window's is ignored", async () => {
  const { writeFileSync } = await import("node:fs");
  const { stopFile, stopRequestedSince } = await import("../dist/state/voice-mode.js");
  mkdirSync(path.dirname(stopFile()), { recursive: true });
  const since = Date.now() - 1000;
  const stop = (o) => writeFileSync(stopFile(), JSON.stringify({ at: Date.now(), ...o }));
  stop({ session: "mine" });
  assert.equal(stopRequestedSince(since, "mine"), true, "own session");
  stop({ session: "other" });
  assert.equal(stopRequestedSince(since, "mine"), false, "another window's stop");
  stop({});
  assert.equal(stopRequestedSince(since, "mine"), true, "no id: an older plugin, still honoured");
  stop({ session: "other" });
  assert.equal(stopRequestedSince(since, null), true, "own session not known yet: as before");
  stop({ session: "mine" });
  assert.equal(stopRequestedSince(Date.now() + 5000, "mine"), false, "older than since");
});
