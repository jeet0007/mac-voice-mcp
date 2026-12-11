// Voice Buddy's idle delivery on a call: the pure step function behind hooks/register.tsx.
import assert from "node:assert/strict";
import test from "node:test";
import { initial, step } from "../hooks/buddy-delivery.mjs";

/** The state after `events`, and the effects of the last one. */
function run(...events) {
  let state = initial;
  let effects = [];
  for (const event of events) ({ state, effects } = step(state, event));
  return { state, effects };
}
const START = { type: "call.start" };
const POLL = { type: "poll" };
const seen = (owner) => ({ type: "call.seen", owner });
const settled = (outcome, reason) => ({ type: "submit.settled", outcome, reason });
const TOAST = "voice-buddy can't pass on what you say while Claude is idle (a turn is running); Claude hears it at its next tool call or listen";

test("a call start watches the inbox; a poll while Claude is idle takes the one delivery slot", () => {
  assert.deepEqual(run(START), { state: { call: "unbound", mainTurn: false, delivering: false }, effects: [{ type: "watch" }] });
  assert.deepEqual(run(START, POLL), { state: { call: "unbound", mainTurn: false, delivering: true }, effects: [{ type: "check" }] });
  assert.deepEqual(run(START, POLL, POLL).effects, [], "a second poll while the first waits on the disk skips");
});

test("nothing is checked with no call, during a main turn, or after a failed submit", () => {
  assert.deepEqual(run(POLL), { state: initial, effects: [] });
  assert.deepEqual(run(START, { type: "turn.start" }, POLL).effects, []);
  assert.deepEqual(run(START, { type: "turn.start" }, { type: "turn.complete" }, POLL).effects, [{ type: "check" }]);
  assert.deepEqual(run(START, POLL, seen("mine"), settled("threw", "x"), POLL).effects, []);
});

test("this window's call submits; another window's call, or none, turns delivery off", () => {
  assert.deepEqual(run(START, POLL, seen("mine")), { state: { call: "mine", mainTurn: false, delivering: true }, effects: [{ type: "submit" }] });
  assert.deepEqual(run(START, POLL, seen("mine"), settled("ok")).state, { call: "mine", mainTurn: false, delivering: false });
  assert.deepEqual(run(START, POLL, seen("mine"), settled("skipped")).state, { call: "mine", mainTurn: false, delivering: false });
  for (const owner of ["other", "none"]) assert.deepEqual(run(START, POLL, seen(owner)), { state: { call: "off", mainTurn: false, delivering: false }, effects: [] }, owner);
  assert.deepEqual(run(START, POLL, seen("unbound")), { state: { call: "unbound", mainTurn: false, delivering: false }, effects: [] }, "waits for the hook to name a window");
});

test("a dropped or failed submit puts the words back, toasts once, and stops delivery until the next call start", () => {
  for (const outcome of ["dropped", "threw"]) {
    assert.deepEqual(run(START, POLL, seen("mine"), settled(outcome, "a turn is running")), {
      state: { call: "broken", mainTurn: false, delivering: false },
      effects: [{ type: "restore" }, { type: "toast", text: TOAST }],
    });
  }
  assert.deepEqual(run(START, POLL, seen("mine"), settled("dropped", "x"), START, POLL).effects, [{ type: "check" }]);
});

test("a call that ends mid-check hands nothing over, and a start mid-check keeps the slot taken", () => {
  assert.deepEqual(run(START, POLL, { type: "call.end" }, seen("mine")), { state: { call: "off", mainTurn: false, delivering: false }, effects: [] });
  assert.deepEqual(run(START, POLL, START, POLL).effects, [], "still one check at a time");
  assert.deepEqual(run(START, POLL, seen("mine"), { type: "call.end" }, settled("threw", "a turn is running")), {
    state: { call: "off", mainTurn: false, delivering: false },
    effects: [{ type: "restore" }, { type: "toast", text: TOAST }],
  });
});

test("after a failed submit, a call that ended or moved away turns delivery off", () => {
  const broken = [START, POLL, seen("mine"), settled("threw", "x")];
  for (const owner of ["none", "other"]) assert.deepEqual(run(...broken, seen(owner)), { state: { ...initial, call: "off" }, effects: [] }, owner);
  assert.deepEqual(run(...broken, seen("mine")).state.call, "broken", "still this window's call: stays off until the next start");
});
