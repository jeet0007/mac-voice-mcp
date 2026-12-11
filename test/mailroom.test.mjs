// A call's words on disk: the server's mailroom and the hook's claim, interleaved across windows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.VOICE_MCP_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), "voice-mail-"));
const DIR = path.join(process.env.VOICE_MCP_CACHE_DIR, "voice-mode");
const { CallMail, post } = await import("../dist/mail/mailroom.js");
const { INBOX_MAX_AGE_MS, mailbox, mailInbox, takeMailbox } = await import("../hooks/voice-files.mjs");
const { takeInterjections } = await import("../hooks/voice-mode-lib.mjs");

const T = Date.now();
let windows = 0;
/** A fresh session id per test: each test gets its own mailboxes. */
const win = (name) => `${name}-${++windows}`;
const boxed = (session) => (existsSync(mailInbox(DIR, session)) ? readdirSync(mailInbox(DIR, session)).map((f) => JSON.parse(readFileSync(path.join(mailInbox(DIR, session), f), "utf8")).text) : []);

test("words said before the hook names a window stay with the server; naming one moves them to its mailbox only", () => {
  const s1 = win("s");
  const mail = new CallMail();
  mail.post("hello", T);
  assert.deepEqual(boxed(s1), [], "no window yet");
  assert.equal(mail.waiting, true);
  mail.poll(s1);
  assert.deepEqual(boxed(s1), ["hello"]);
  assert.equal(mail.waiting, true, "in the mailbox, not yet handed to Claude");
  assert.deepEqual(takeInterjections(DIR, win("other")), []);
  assert.deepEqual(takeInterjections(DIR, s1), ["hello"]);
  assert.equal(mail.waiting, false);
  mail.close();
});

test("once a window holds the call, new words go straight to its mailbox, files only this account can read", () => {
  const s1 = win("s");
  const mail = new CallMail();
  mail.poll(s1);
  mail.post("use main", T + 10);
  assert.deepEqual(boxed(s1), ["use main"]);
  const [name] = readdirSync(mailInbox(DIR, s1));
  assert.equal(statSync(path.join(mailInbox(DIR, s1), name)).mode & 0o777, 0o600);
  assert.equal(statSync(mailInbox(DIR, s1)).mode & 0o777, 0o700);
  mail.close();
});

test("A, then B, then A again: each window only ever sees words said while it held the call", () => {
  const [a, b] = [win("a"), win("b")];
  const first = new CallMail();
  first.poll(a);
  first.post("for A", T + 10);
  assert.deepEqual(takeInterjections(DIR, a), ["for A"]);
  first.close(); // B asked for the call

  const second = new CallMail();
  second.post("for B", T + 20);
  second.poll(b);
  assert.deepEqual(takeInterjections(DIR, a), []);
  assert.deepEqual(boxed(b), ["for B"]);
  second.close();

  const third = new CallMail();
  third.poll(a);
  third.post("for A again", T + 510);
  assert.deepEqual(takeInterjections(DIR, b), [], "nothing reaches B any more");
  assert.deepEqual(takeInterjections(DIR, a), ["for A again"]);
  third.close();
});

test("three windows: only the one call.json names gets the words", () => {
  const [s1, s2, s3] = [win("s"), win("s"), win("s")];
  const mail = new CallMail();
  mail.poll(s2);
  mail.post("deploy it", T + 10);
  assert.deepEqual(takeInterjections(DIR, s1), []);
  assert.deepEqual(takeInterjections(DIR, s3), []);
  assert.deepEqual(takeInterjections(DIR, s2), ["deploy it"]);
  mail.close();
});

test("work-listen in one window while a call is on in another: each window's words stay its own, and the call's end keeps the other's", () => {
  const [c, b] = [win("c"), win("b")];
  post("stop", c, T); // C's work listener heard "Claude, stop" before B's call took the mic
  const mail = new CallMail();
  mail.poll(b);
  mail.post("use main", T + 20);
  mail.close();
  assert.deepEqual(takeInterjections(DIR, b), []);
  assert.deepEqual(takeInterjections(DIR, c), ["stop"]);
});

test("the call's end discards what wasn't handed over, as before mailboxes", () => {
  const s1 = win("s");
  const mail = new CallMail();
  mail.poll(s1);
  mail.post("never mind", T + 10);
  mail.close();
  assert.deepEqual(boxed(s1), []);
});

test("the holder's session folder is made private the moment the server knows it, before any words", () => {
  const s1 = win("s");
  const mail = new CallMail();
  mail.poll(s1);
  assert.equal(statSync(mailbox(DIR, s1)).mode & 0o777, 0o700);
  mail.close();
});

test("a claim left behind by a taker that died is swept once it is older than the age limit", () => {
  const s1 = win("s");
  const inbox = mailInbox(DIR, s1);
  mkdirSync(inbox, { recursive: true });
  const old = path.join(inbox, "1-aaaaaa.json.99999.taken");
  const fresh = path.join(inbox, "2-bbbbbb.json.99999.taken");
  writeFileSync(old, JSON.stringify({ text: "said long ago", at: 1 }));
  writeFileSync(fresh, JSON.stringify({ text: "being taken now", at: T }));
  const past = (T - INBOX_MAX_AGE_MS - 1000) / 1000;
  utimesSync(old, past, past);
  assert.deepEqual(takeMailbox(DIR, s1, T), []);
  assert.deepEqual(readdirSync(inbox), ["2-bbbbbb.json.99999.taken"], "the stale claim is gone; a live taker's is left");
});

test("words Voice Buddy has claimed still count as waiting until it hands them over and removes them", () => {
  const s1 = win("s");
  const mail = new CallMail();
  mail.poll(s1);
  mail.post("use main", T);
  const [name] = readdirSync(mailInbox(DIR, s1));
  const claimed = path.join(mailInbox(DIR, s1), `${name}.buddy.taken`);
  renameSync(path.join(mailInbox(DIR, s1), name), claimed);
  assert.equal(mail.waiting, true);
  assert.deepEqual(takeInterjections(DIR, s1), [], "the hook leaves Voice Buddy's claim alone");
  rmSync(claimed);
  assert.equal(mail.waiting, false);
  mail.close();
});
