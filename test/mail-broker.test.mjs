// Who gets the user's words on a call, and when Voice Buddy may hand them to idle Claude: the pure broker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GRANT_TIMEOUT_MS, TAKE_TIMEOUT_MS, initial, step } from "../dist/mail/broker.js";

const EPOCH = 1_000;

/** The broker from `initial(EPOCH)`, fed `events` in order: each event's effects, and the state after. */
function run(...events) {
  let state = initial(EPOCH);
  const effects = events.map((e) => {
    const [next, fx] = step(state, e);
    state = next;
    return fx;
  });
  return { state, effects, last: effects.at(-1) };
}

const posted = (at) => ({ at, type: "posted" });
const polled = (at, holder, report = null, waiting = false) => ({ at, type: "polled", holder, waiting, report });
const granted = (at, n, count) => ({ at, type: "granted", n, count });
const report = (seq, fields = {}) => ({ epoch: EPOCH, seq, turn: "idle", taking: null, done: 0, outcome: null, ...fields });
const IDLE_S1 = polled(10, "s1", report(1));

test("words said before a window holds the call stay with the server; the hook naming one addresses them to it", () => {
  const before = run(posted(5));
  assert.deepEqual(before.last, [], "no window to address them to");
  assert.equal(before.state.waiting, true);
  assert.deepEqual(run(posted(5), polled(10, "s1", null, true)).last, [{ type: "address", to: "s1" }]);
});

test("with Voice Buddy idle in the holding window, new words are granted at once, numbered from 1", () => {
  const r = run(IDLE_S1, posted(20));
  assert.deepEqual(r.last, [
    { type: "address", to: "s1" },
    { type: "grant", n: 1, to: "s1" },
  ]);
  assert.deepEqual(r.state.grant, { n: 1, to: "s1", at: 20, taken: null, withdrawn: null });
});

test("no Voice Buddy report, a busy turn, or another call's report: words wait in the mailbox for the hook or listen", () => {
  assert.deepEqual(run(polled(10, "s1"), posted(20)).last, [{ type: "address", to: "s1" }]);
  assert.deepEqual(run(polled(10, "s1", report(1, { turn: "busy" })), posted(20)).last, [{ type: "address", to: "s1" }]);
  assert.deepEqual(run(polled(10, "s1", report(1, { epoch: 999 })), posted(20)).last, [{ type: "address", to: "s1" }], "stale epoch");
});

test("the idle edge: words waiting in the mailbox are granted on the first poll that reads an idle report", () => {
  const r = run(polled(10, "s1", report(1, { turn: "busy" })), posted(20), polled(30, "s1", report(2), true));
  assert.deepEqual(r.last, [{ type: "grant", n: 1, to: "s1" }]);
});

test("one grant at a time; an entered grant is settled and the next words get grant 2", () => {
  const r = run(IDLE_S1, posted(20), posted(30));
  assert.deepEqual(r.last, [{ type: "address", to: "s1" }], "grant 1 is still out");
  const after = run(IDLE_S1, posted(20), polled(40, "s1", report(2, { done: 1, outcome: "entered" })), posted(50));
  assert.deepEqual(after.effects[2], [{ type: "settle", n: 1, to: "s1" }]);
  assert.deepEqual(after.last, [
    { type: "address", to: "s1" },
    { type: "grant", n: 2, to: "s1" },
  ]);
});

test("a grant the hook emptied first (nothing claimed) is forgotten", () => {
  const r = run(IDLE_S1, posted(20), granted(21, 1, 0));
  assert.equal(r.state.grant, null);
  assert.deepEqual(r.last, []);
  assert.equal(run(IDLE_S1, posted(20), granted(21, 1, 1)).state.grant.n, 1, "claimed: still out");
});

test("Voice Buddy found Claude busy, or the grant gone: the words go back to the mailbox, no note", () => {
  for (const outcome of ["busy", "withdrawn"]) {
    const r = run(IDLE_S1, posted(20), polled(40, "s1", report(2, { done: 1, outcome, turn: "busy" })));
    assert.deepEqual(r.last, [{ type: "requeue", n: 1, to: "s1", suspect: false }, { type: "address", to: "s1" }], outcome);
    assert.equal(r.state.grant, null);
  }
});

test("a dropped submit is retried once; a second drop says so out loud and leaves the words for listen or the hook", () => {
  const drop1 = polled(40, "s1", report(2, { done: 1, outcome: "dropped" }), false);
  const once = run(IDLE_S1, posted(20), drop1);
  assert.deepEqual(once.last, [{ type: "requeue", n: 1, to: "s1", suspect: false }, { type: "address", to: "s1" }, { type: "grant", n: 2, to: "s1" }], "retried");
  const twice = run(IDLE_S1, posted(20), drop1, polled(60, "s1", report(3, { done: 2, outcome: "threw" })));
  assert.deepEqual(twice.last, [{ type: "requeue", n: 2, to: "s1", suspect: false }, { type: "address", to: "s1" }, { type: "announce" }]);
  assert.equal(twice.state.courier, "broken");
  assert.deepEqual(run(IDLE_S1, posted(20), drop1, polled(60, "s1", report(3, { done: 2, outcome: "dropped" })), polled(80, "s1", report(4), true), posted(90)).last, [{ type: "address", to: "s1" }], "no more grants on this call");
});

test("a grant Voice Buddy reported taking is never withdrawn on the grant timeout", () => {
  const r = run(IDLE_S1, posted(20), polled(40, "s1", report(2, { taking: 1 })), polled(20 + 3 * GRANT_TIMEOUT_MS, "s1", report(2, { taking: 1 })));
  assert.deepEqual(r.last, []);
  assert.equal(r.state.grant.taken, 40);
  assert.deepEqual(run(IDLE_S1, posted(20), polled(40, "s1", report(2, { taking: 1 })), polled(50, "s1", report(3, { done: 1, outcome: "entered" }))).last, [{ type: "settle", n: 1, to: "s1" }]);
});

test("a grant nobody took in time is withdrawn, and requeued plainly on a fresh report that doesn't take it", () => {
  const timeout = polled(20 + GRANT_TIMEOUT_MS, "s1", report(1));
  const withdrawn = run(IDLE_S1, posted(20), timeout);
  assert.deepEqual(withdrawn.last, [{ type: "withdraw", n: 1, to: "s1" }]);
  assert.deepEqual(withdrawn.state.grant.withdrawn, { at: 20 + GRANT_TIMEOUT_MS, seq: 1 });
  assert.equal(withdrawn.state.courier, "unknown", "no grant until Voice Buddy reports again");
  const fresh = polled(30 + GRANT_TIMEOUT_MS, "s1", report(2));
  assert.deepEqual(run(IDLE_S1, posted(20), timeout, fresh).last, [{ type: "requeue", n: 1, to: "s1", suspect: false }, { type: "address", to: "s1" }, { type: "grant", n: 2, to: "s1" }]);
});

test("a withdrawn grant submitted late is settled, not requeued: the words reach Claude once", () => {
  const timeout = polled(20 + GRANT_TIMEOUT_MS, "s1", report(1));
  const late = run(IDLE_S1, posted(20), timeout, polled(40 + GRANT_TIMEOUT_MS, "s1", report(2, { taking: 1, turn: "idle" })), polled(60 + GRANT_TIMEOUT_MS, "s1", report(3, { done: 1, outcome: "entered" })));
  assert.deepEqual(late.effects[3], [], "taking: Voice Buddy has it");
  assert.deepEqual(late.last, [{ type: "settle", n: 1, to: "s1" }]);
});

test("a withdrawn grant with no fresh report is requeued with the may-repeat note", () => {
  const r = run(IDLE_S1, posted(20), polled(20 + GRANT_TIMEOUT_MS, "s1", report(1)), polled(20 + 2 * GRANT_TIMEOUT_MS, "s1", report(1)));
  assert.deepEqual(r.last, [{ type: "requeue", n: 1, to: "s1", suspect: true }, { type: "address", to: "s1" }]);
});

test("a report from another call (a stale epoch), or one already read, changes nothing", () => {
  const stale = run(IDLE_S1, posted(20), polled(40, "s1", { ...report(5, { done: 1, outcome: "entered" }), epoch: 999 }));
  assert.deepEqual(stale.last, []);
  assert.equal(stale.state.grant.n, 1);
  const old = run(IDLE_S1, posted(20), polled(40, "s1", report(1, { done: 1, outcome: "entered" })));
  assert.deepEqual(old.last, [], "seq 1 was read already");
});

test("call.json naming another window: an untaken grant is requeued with the note and new words go to the new holder", () => {
  const r = run(IDLE_S1, posted(20), polled(40, "s2", null, false));
  assert.deepEqual(r.last, [{ type: "requeue", n: 1, to: "s1", suspect: true }, { type: "address", to: "s2" }]);
  assert.equal(r.state.courier, "unknown");
  const taken = run(IDLE_S1, posted(20), polled(30, "s1", report(2, { taking: 1 })), polled(40, "s2"));
  assert.deepEqual(taken.last, [{ type: "settle", n: 1, to: "s1" }, { type: "address", to: "s2" }], "the first window's Voice Buddy has it");
  assert.deepEqual(run(IDLE_S1, polled(40, null), posted(50)).last, [], "no holder: words stay with the server");
});

test("a taken grant whose job Voice Buddy lost (a fresh report neither taking nor done with it) is requeued with the note", () => {
  const lost = run(IDLE_S1, posted(20), polled(40, "s1", report(2, { taking: 1 })), polled(60, "s1", report(3)));
  assert.deepEqual(lost.last, [{ type: "requeue", n: 1, to: "s1", suspect: true }, { type: "address", to: "s1" }, { type: "grant", n: 2, to: "s1" }]);
  const unknown = run(IDLE_S1, posted(20), polled(40, "s1", report(2, { taking: 1 })), polled(60, "s1", report(3, { done: 1, outcome: "unknown", turn: "busy" })));
  assert.deepEqual(unknown.last, [{ type: "requeue", n: 1, to: "s1", suspect: true }, { type: "address", to: "s1" }]);
  assert.equal(unknown.state.drops, 0, "not a drop: no retry, no announcement");
});

test("a taken grant nobody settles within TAKE_TIMEOUT_MS is requeued with the note", () => {
  const taking = polled(40, "s1", report(2, { taking: 1 }));
  assert.deepEqual(run(IDLE_S1, posted(20), taking, polled(39 + TAKE_TIMEOUT_MS, "s1", report(2, { taking: 1 }))).last, []);
  const r = run(IDLE_S1, posted(20), taking, polled(40 + TAKE_TIMEOUT_MS, "s1", report(2, { taking: 1 })));
  assert.deepEqual(r.last, [{ type: "requeue", n: 1, to: "s1", suspect: true }, { type: "address", to: "s1" }]);
  assert.equal(r.state.courier, "unknown", "no new grant until Voice Buddy reports again");
});

test("after the call moves away and back, the window's report from before the move is not fresh", () => {
  const back = run(polled(10, "s1", report(5)), polled(20, "s2"), polled(30, "s1", report(5)), posted(40));
  assert.deepEqual(back.last, [{ type: "address", to: "s1" }], "no grant on the old idle report");
  assert.equal(back.state.courier, "unknown");
  assert.deepEqual(run(polled(10, "s1", report(5)), polled(20, "s2"), polled(30, "s1", report(5)), polled(40, "s1", report(6), true)).last, [{ type: "grant", n: 1, to: "s1" }]);
});
