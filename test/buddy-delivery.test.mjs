// Voice Buddy's idle delivery on a call: the pure step function behind hooks/register.tsx.
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_FAILURES, initial, step } from "../hooks/buddy-delivery.mjs";

/** The state after `events`, and the effects of the last one. */
function run(...events) {
  let state = initial;
  let effects = [];
  for (const event of events) ({ state, effects } = step(state, event));
  return { state, effects };
}
const EPOCH = 1_000_000;
const START = { type: "call.start" };
const mine = (waiting = false, startedAt = EPOCH) => ({ type: "seen", call: { startedAt, owner: "mine" }, waiting });
const settled = (n, outcome, reason) => ({ type: "settled", n, outcome, ...(reason && { reason }) });
const CLAIMING = [START, mine(true)];

test("a call start watches; with no call on, a look at call.json changes nothing", () => {
  assert.deepEqual(run(START).effects, [{ type: "watch" }]);
  assert.deepEqual(run(mine(true)).effects, []);
});

test("words waiting in this window's mailbox while Claude is idle are claimed, one job at a time", () => {
  assert.deepEqual(run(...CLAIMING).effects, [{ type: "claim", n: 1 }]);
  assert.deepEqual(run(...CLAIMING, mine(true)).effects, [], "a second beat while claiming claims nothing");
  assert.deepEqual(run(START, mine(false)).effects, [], "an empty mailbox: nothing to claim");
});

test("during a main turn nothing is claimed (the hook delivers then); a subagent's turn doesn't count", () => {
  assert.deepEqual(run(START, { type: "turn.start" }, mine(true)).effects, []);
  assert.deepEqual(run(START, { type: "turn.start" }, { type: "turn.complete" }, mine(true)).effects, [{ type: "claim", n: 1 }]);
  assert.deepEqual(run(START, { type: "turn.start", agentId: "sub" }, mine(true)).effects, [{ type: "claim", n: 1 }]);
});

test("another window's call, or none, turns delivery off; a call no window is named for yet waits", () => {
  assert.equal(run(START, { type: "seen", call: { startedAt: 0, owner: "other" }, waiting: true }).state.call, "off");
  assert.equal(run(START, { type: "seen", call: null, waiting: false }).state.call, "off");
  const unbound = run(START, { type: "seen", call: { startedAt: EPOCH, owner: "unbound" }, waiting: true });
  assert.deepEqual([unbound.state.call, unbound.effects], ["on", []]);
});

test("handed over: the claimed files are removed; the next words are job 2", () => {
  assert.deepEqual(run(...CLAIMING, settled(1, "entered")).effects, [{ type: "finish", n: 1 }]);
  assert.deepEqual(run(...CLAIMING, settled(1, "entered"), mine(true)).effects, [{ type: "claim", n: 2 }]);
});

test("nothing claimed (the hook took the words first) ends the job with nothing to do", () => {
  assert.deepEqual(run(...CLAIMING, settled(1, "empty")).effects, []);
  assert.equal(run(...CLAIMING, settled(1, "empty")).state.job, null);
});

test("the call moved away between the claim and the submit: the words go back, unmarked", () => {
  assert.deepEqual(run(...CLAIMING, settled(1, "moved")).effects, [{ type: "putBack", n: 1, mayRepeat: false }]);
});

test("a dropped or failed submit puts the words back with a toast; after MAX_FAILURES failures idle delivery stops for the call", () => {
  assert.equal(MAX_FAILURES, 2);
  const once = run(...CLAIMING, settled(1, "dropped", "a turn is running"));
  assert.deepEqual(once.effects, [
    { type: "putBack", n: 1, mayRepeat: false },
    { type: "toast", text: "voice-buddy couldn't hand what you said to Claude (a turn is running)" },
  ]);
  const twice = [...CLAIMING, settled(1, "dropped", "a turn is running"), mine(true), settled(2, "threw", "boom")];
  assert.deepEqual(run(...CLAIMING, settled(1, "dropped", "x"), mine(true)).effects, [{ type: "claim", n: 2 }], "tried once more");
  assert.deepEqual(run(...twice).effects, [
    { type: "putBack", n: 2, mayRepeat: false },
    { type: "toast", text: "voice-buddy couldn't hand what you said to Claude (boom). Claude gets it at its next tool call or listen." },
  ]);
  assert.deepEqual(run(...twice, mine(true)).effects, [], "no more claims this call");
  assert.deepEqual(run(...twice, START, mine(true)).effects.at(-1), { type: "claim", n: 3 }, "a new call tries again");
});

test("a submit that didn't settle in time goes back marked may-repeat; its late answer changes nothing", () => {
  const timedOut = [...CLAIMING, settled(1, "unknown", "Claude Code didn't take it within 30 s")];
  assert.deepEqual(run(...timedOut).effects, [
    { type: "putBack", n: 1, mayRepeat: true },
    { type: "toast", text: "voice-buddy couldn't hand what you said to Claude (Claude Code didn't take it within 30 s)" },
  ]);
  assert.deepEqual(run(...timedOut, settled(1, "entered")).effects, []);
  assert.deepEqual(run(...timedOut, mine(true), settled(1, "entered")).state.job, { n: 2, callStartedAt: EPOCH }, "job 2 is untouched");
});

test("a job from an earlier call that fails is discarded, not put back into the next call's mailbox", () => {
  const next = [...CLAIMING, { type: "call.end" }, START, mine(false, EPOCH + 1)];
  assert.deepEqual(run(...next, settled(1, "threw", "x")).effects, [{ type: "finish", n: 1 }]);
});

test("a hang-up or a move while a submit is in flight never deletes the words: the outcome decides", () => {
  const other = { type: "seen", call: { startedAt: 0, owner: "other" }, waiting: false };
  for (const gone of [{ type: "call.end" }, other]) {
    assert.deepEqual(run(...CLAIMING, gone, settled(1, "dropped", "x")).effects[0], { type: "putBack", n: 1, mayRepeat: false }, gone.type);
    assert.deepEqual(run(...CLAIMING, gone, settled(1, "moved")).effects, [{ type: "putBack", n: 1, mayRepeat: false }], gone.type);
    assert.deepEqual(run(...CLAIMING, gone, settled(1, "unknown", "x")).effects[0], { type: "putBack", n: 1, mayRepeat: true }, gone.type);
    assert.deepEqual(run(...CLAIMING, gone, settled(1, "entered")).effects, [{ type: "finish", n: 1 }], gone.type);
  }
});
