// A call's words on disk: the server's mailroom, the hook's claim and Voice Buddy's report files, interleaved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.VOICE_MCP_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), "voice-mail-"));
const DIR = path.join(process.env.VOICE_MCP_CACHE_DIR, "voice-mode");
const { CallMail, post } = await import("../dist/mail/mailroom.js");
const { MAY_REPEAT_NOTE } = await import("../dist/texts.js");
const { TAKE_TIMEOUT_MS } = await import("../dist/mail/broker.js");
const { buddyFile, grantFile, INBOX_MAX_AGE_MS, mailbox, mailInbox, takeMailbox } = await import("../hooks/voice-files.mjs");
const { takeInterjections } = await import("../hooks/voice-mode-lib.mjs");

const T = Date.now();
const EPOCH = T;
let windows = 0;
/** A fresh session id per test: each test gets its own mailboxes. */
const win = (name) => `${name}-${++windows}`;

/** What Voice Buddy writes after it reads a grant or a turn edge. */
function buddy(session, seq, fields = {}, epoch = EPOCH) {
  mkdirSync(path.dirname(buddyFile(DIR, session)), { recursive: true });
  writeFileSync(buddyFile(DIR, session), JSON.stringify({ epoch, seq, turn: "idle", taking: null, done: 0, outcome: null, ...fields }));
}
const grantOf = (session) => (existsSync(grantFile(DIR, session)) ? JSON.parse(readFileSync(grantFile(DIR, session), "utf8")) : null);
const boxed = (session) => (existsSync(mailInbox(DIR, session)) ? readdirSync(mailInbox(DIR, session)).map((f) => JSON.parse(readFileSync(path.join(mailInbox(DIR, session), f), "utf8")).text) : []);

function call(epoch = EPOCH) {
  const said = [];
  return { mail: new CallMail(epoch, () => said.push("announce")), said };
}

test("words said before the hook names a window stay with the server; naming one moves them to its mailbox only", () => {
  const s1 = win("s");
  const { mail } = call();
  mail.post("hello", T);
  assert.deepEqual(boxed(s1), [], "no window yet");
  assert.equal(mail.waiting, true);
  mail.poll(s1, T + 250);
  assert.deepEqual(boxed(s1), ["hello"]);
  assert.deepEqual(takeInterjections(DIR, win("other")), []);
  assert.deepEqual(takeInterjections(DIR, s1), ["hello"]);
  mail.poll(s1, T + 500);
  assert.equal(mail.waiting, false);
  mail.close();
});

test("with Voice Buddy idle, new words become one grant at once, out of the hook's reach, until reported entered", () => {
  const s1 = win("s");
  const { mail } = call();
  buddy(s1, 1);
  mail.poll(s1, T);
  mail.post("use the other branch", T + 10);
  assert.deepEqual(grantOf(s1), { epoch: EPOCH, n: 1, text: "use the other branch", at: T + 10 });
  assert.equal(statSync(grantFile(DIR, s1)).mode & 0o777, 0o600, "it holds the user's words");
  assert.equal(statSync(path.dirname(grantFile(DIR, s1))).mode & 0o777, 0o700);
  assert.deepEqual(takeInterjections(DIR, s1), [], "granted words aren't in the mailbox");
  assert.equal(mail.waiting, true, "not handed over yet");
  buddy(s1, 2, { taking: 1 });
  mail.poll(s1, T + 200);
  buddy(s1, 3, { done: 1, outcome: "entered", turn: "busy" });
  mail.poll(s1, T + 400);
  assert.equal(grantOf(s1), null);
  assert.equal(mail.waiting, false);
  mail.close();
});

test("hook against grant in one window: whichever claims first hands the words over, the other gets nothing", () => {
  const s1 = win("s");
  const { mail } = call();
  buddy(s1, 1, { turn: "busy" });
  mail.poll(s1, T);
  mail.post("run the tests", T + 10);
  assert.deepEqual(takeInterjections(DIR, s1), ["run the tests"], "the hook first, mid-turn");
  buddy(s1, 2);
  mail.poll(s1, T + 250);
  assert.equal(grantOf(s1), null, "nothing left to grant");
  assert.equal(mail.waiting, false);

  mail.post("and skip lint", T + 300);
  assert.deepEqual(grantOf(s1)?.text, "and skip lint", "the grant first");
  assert.deepEqual(takeInterjections(DIR, s1), []);
  mail.close();
});

test("a grant that times out is withdrawn; Voice Buddy's late submit is settled, not handed over twice", () => {
  const s1 = win("s");
  const { mail } = call();
  buddy(s1, 1);
  mail.poll(s1, T);
  mail.post("use main", T + 10);
  mail.poll(s1, T + 5010);
  assert.equal(grantOf(s1), null, "withdrawn");
  assert.deepEqual(boxed(s1), [], "but not requeued yet");
  buddy(s1, 2, { taking: 1 }); // it read the grant just before the withdrawal
  mail.poll(s1, T + 5260);
  buddy(s1, 3, { done: 1, outcome: "entered" });
  mail.poll(s1, T + 5510);
  assert.deepEqual(boxed(s1), []);
  assert.deepEqual(takeInterjections(DIR, s1), []);
  assert.equal(mail.waiting, false);
  mail.close();
});

test("a withdrawn grant with no word from Voice Buddy goes back to the mailbox with the may-repeat note", () => {
  const s1 = win("s");
  const { mail } = call();
  buddy(s1, 1);
  mail.poll(s1, T);
  mail.post("use main", T + 10);
  mail.poll(s1, T + 5010);
  mail.poll(s1, T + 10_010);
  assert.deepEqual(boxed(s1), [`${MAY_REPEAT_NOTE}use main`]);
  assert.equal(grantOf(s1), null);
  mail.close();
});

test("a fresh report after a withdrawal that doesn't take it requeues the words plainly", () => {
  const s1 = win("s");
  const { mail } = call();
  buddy(s1, 1, { turn: "busy" });
  mail.poll(s1, T);
  buddy(s1, 2);
  mail.poll(s1, T + 1);
  mail.post("use main", T + 10);
  mail.poll(s1, T + 5010);
  buddy(s1, 3, { turn: "busy" });
  mail.poll(s1, T + 5260);
  assert.deepEqual(boxed(s1), ["use main"]);
  mail.close();
});

test("a dropped submit is granted once more; a second drop says one line out loud and leaves the words for listen or the hook", () => {
  const s1 = win("s");
  const { mail, said } = call();
  buddy(s1, 1);
  mail.poll(s1, T);
  mail.post("use main", T + 10);
  buddy(s1, 2, { done: 1, outcome: "dropped" });
  mail.poll(s1, T + 250);
  assert.deepEqual(grantOf(s1), { epoch: EPOCH, n: 2, text: "use main", at: T + 250 });
  buddy(s1, 3, { done: 2, outcome: "dropped" });
  mail.poll(s1, T + 500);
  assert.deepEqual(said, ["announce"]);
  assert.equal(grantOf(s1), null);
  assert.deepEqual(takeInterjections(DIR, s1), ["use main"]);
  buddy(s1, 4);
  mail.post("and this", T + 750);
  assert.equal(grantOf(s1), null, "no more grants on this call");
  assert.deepEqual(said, ["announce"], "said once");
  mail.close();
});

test("a report or a grant from an earlier call is ignored", () => {
  const s1 = win("s");
  const { mail } = call();
  buddy(s1, 9, {}, EPOCH - 1);
  mail.poll(s1, T);
  mail.post("use main", T + 10);
  assert.equal(grantOf(s1), null);
  assert.deepEqual(boxed(s1), ["use main"]);
  mail.close();
});

test("A, then B, then A again with words in flight: each window only ever sees words said while it held the call", () => {
  const [a, b] = [win("a"), win("b")];
  const first = call(EPOCH);
  buddy(a, 1);
  first.mail.poll(a, T);
  first.mail.post("for A", T + 10);
  assert.equal(grantOf(a)?.text, "for A");
  first.mail.close(); // B asked for the call
  assert.equal(grantOf(a), null, "A's grant is withdrawn at hand-off");

  const second = call(EPOCH + 1);
  second.mail.post("for B", T + 20);
  second.mail.poll(b, T + 250);
  assert.deepEqual(takeInterjections(DIR, a), []);
  assert.equal(grantOf(a), null);
  assert.deepEqual(boxed(b), ["for B"], "B's Voice Buddy hasn't reported: the hook or listen takes it");
  second.mail.close();

  const third = call(EPOCH + 2);
  third.mail.poll(a, T + 500);
  third.mail.post("for A again", T + 510);
  assert.equal(grantOf(a), null, "A's report is from its first call");
  buddy(a, 2, {}, EPOCH + 2);
  third.mail.poll(a, T + 750);
  assert.deepEqual(grantOf(a), { epoch: EPOCH + 2, n: 1, text: "for A again", at: T + 750 });
  assert.deepEqual(takeInterjections(DIR, b), [], "nothing reaches B any more");
  third.mail.close();
});

test("three windows: only the one call.json names gets the words", () => {
  const [s1, s2, s3] = [win("s"), win("s"), win("s")];
  const { mail } = call();
  mail.poll(s2, T);
  mail.post("deploy it", T + 10);
  assert.deepEqual(takeInterjections(DIR, s1), []);
  assert.deepEqual(takeInterjections(DIR, s3), []);
  assert.deepEqual(takeInterjections(DIR, s2), ["deploy it"]);
  mail.close();
});

test("work-listen in one window while a call is on in another: each window's words stay its own, and the call's end keeps the other's", () => {
  const [c, b] = [win("c"), win("b")];
  post("stop", c, T); // C's work listener heard "Claude, stop" before B's call took the mic
  const { mail } = call();
  mail.poll(b, T + 10);
  mail.post("use main", T + 20);
  mail.close();
  assert.deepEqual(takeInterjections(DIR, b), []);
  assert.deepEqual(takeInterjections(DIR, c), ["stop"]);
});

test("the call's end discards what wasn't handed over, as before mailboxes", () => {
  const s1 = win("s");
  const { mail } = call();
  mail.poll(s1, T);
  mail.post("never mind", T + 10);
  mail.close();
  assert.deepEqual(boxed(s1), []);
});

test("the holder's session folder is made private the moment the server knows it, before any words", () => {
  const s1 = win("s");
  const { mail } = call();
  mail.poll(s1, T);
  assert.equal(statSync(mailbox(DIR, s1)).mode & 0o777, 0o700, "Voice Buddy's first buddy.json has a folder to land in");
  mail.close();
});

test("Voice Buddy reloaded mid-take: its report of the lost job puts the words back once, with the note", () => {
  const s1 = win("s");
  const { mail } = call();
  buddy(s1, 1);
  mail.poll(s1, T);
  mail.post("use main", T + 10);
  buddy(s1, 2, { taking: 1 });
  mail.poll(s1, T + 250);
  buddy(s1, 3, { done: 1, outcome: "unknown", turn: "busy" }); // the reloaded mod never submits it again
  mail.poll(s1, T + 500);
  assert.equal(grantOf(s1), null);
  assert.deepEqual(takeInterjections(DIR, s1), [`${MAY_REPEAT_NOTE}use main`]);
  assert.deepEqual(takeInterjections(DIR, s1), [], "once");
  assert.equal(mail.waiting, false);
  mail.close();
});

test("a lost job re-granted and lost again carries the note once", () => {
  const s1 = win("s");
  const { mail } = call();
  buddy(s1, 1);
  mail.poll(s1, T);
  mail.post("use main", T + 10);
  buddy(s1, 2, { taking: 1 });
  mail.poll(s1, T + 250);
  buddy(s1, 3);
  mail.poll(s1, T + 500);
  assert.deepEqual(grantOf(s1)?.text, `${MAY_REPEAT_NOTE}use main`, "granted again, marked");
  mail.poll(s1, T + 5500);
  mail.poll(s1, T + 10_500);
  assert.deepEqual(boxed(s1), [`${MAY_REPEAT_NOTE}use main`]);
  mail.close();
});

test("a submit that never settles gives the words back with the note after TAKE_TIMEOUT_MS", () => {
  const s1 = win("s");
  const { mail } = call();
  buddy(s1, 1);
  mail.poll(s1, T);
  mail.post("use main", T + 10);
  buddy(s1, 2, { taking: 1 });
  mail.poll(s1, T + 250);
  mail.poll(s1, T + 250 + TAKE_TIMEOUT_MS);
  assert.equal(grantOf(s1), null);
  assert.deepEqual(takeInterjections(DIR, s1), [`${MAY_REPEAT_NOTE}use main`]);
  assert.equal(mail.waiting, false);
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
