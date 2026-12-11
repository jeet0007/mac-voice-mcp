// Voice Buddy's idle delivery on a call: the pure step function behind hooks/register.tsx.
import assert from "node:assert/strict";
import test from "node:test";
import { EFFECT_STRINGS, EVENT_STRINGS, TRACE_FIELDS, initial, step, trace } from "../hooks/buddy-delivery.mjs";

/** The state after `events`, and the effects of the last one. */
function run(...events) {
  let state = initial;
  let effects = [];
  for (const event of events) ({ state, effects } = step(state, event));
  return { state, effects };
}
const EPOCH = 1_000_000;
const START = { type: "call.start" };
const mine = (grant = null, last = null) => ({ type: "seen", at: 5_000_000, call: { epoch: EPOCH, owner: "mine" }, grant, last });
const grant = (n, text = "use main", epoch = EPOCH) => ({ epoch, n, text });
const report = (seq, fields = {}) => ({ type: "report", report: { epoch: EPOCH, seq, turn: "idle", taking: null, done: 0, outcome: null, ...fields } });
const ON = [START, mine()];

test("a call start watches; with no call on, a look at call.json changes nothing", () => {
  assert.deepEqual(run(START).effects, [{ type: "watch" }]);
  assert.deepEqual(run(mine(grant(1))), { state: initial, effects: [] });
  assert.deepEqual(run(START, { type: "call.end" }, mine(grant(1))).effects, []);
});

test("seeing this window's call reports Claude's turn to the server, sequenced past any earlier report", () => {
  assert.deepEqual(run(...ON).effects, [report(5_000_000)]);
  assert.deepEqual(run(START, { type: "turn.start" }, mine()).effects, [report(5_000_000, { turn: "busy" })]);
  assert.deepEqual(run(...ON, { type: "turn.start" }).effects, [report(5_000_001, { turn: "busy" })], "every turn edge");
  assert.deepEqual(run(...ON, { type: "turn.start", agentId: "sub" }).effects, [], "a subagent's turn is not Claude's");
  const reloaded = run(START, mine(null, { epoch: EPOCH, seq: 6_000_000, turn: "busy", taking: null, done: 4, outcome: "entered" }));
  assert.deepEqual(reloaded.effects, [report(6_000_001, { done: 4, outcome: "entered" })], "after a reload: carries on from its own last report");
});

test("another window's call, or none, turns delivery off; a call no window is named for yet waits", () => {
  for (const call of [null, { epoch: EPOCH, owner: "other" }]) {
    const r = run(START, { type: "seen", at: 1, call, grant: null, last: null });
    assert.deepEqual(r, { state: initial, effects: [] }, JSON.stringify(call));
  }
  assert.deepEqual(run(START, { type: "seen", at: 1, call: { epoch: EPOCH, owner: "unbound" }, grant: null, last: null }).effects, []);
});

test("a grant while Claude is idle: report taking it first, then confirm it is still ours, then submit", () => {
  const taking = run(...ON, mine(grant(1)));
  assert.deepEqual(taking.effects, [report(5_000_001, { taking: 1 }), { type: "confirm", n: 1 }]);
  assert.deepEqual(run(...ON, mine(grant(1)), { type: "confirmed", ok: true }).effects, [{ type: "submit", n: 1, text: "use main" }]);
  const entered = run(...ON, mine(grant(1)), { type: "confirmed", ok: true }, { type: "settled", n: 1, outcome: "entered" });
  assert.deepEqual(entered.effects, [report(5_000_002, { done: 1, outcome: "entered" })]);
});

test("the same grant seen by two overlapping polls is submitted once", () => {
  assert.deepEqual(run(...ON, mine(grant(1)), mine(grant(1))).effects, []);
  assert.deepEqual(run(...ON, mine(grant(1)), { type: "confirmed", ok: true }, { type: "settled", n: 1, outcome: "entered" }, mine(grant(1))).effects, [], "already done");
});

test("a grant seen during a main turn goes back to the server for the hook", () => {
  assert.deepEqual(run(...ON, { type: "turn.start" }, mine(grant(1))).effects, [report(5_000_002, { turn: "busy", done: 1, outcome: "busy" })]);
});

test("a grant withdrawn, or a call moved, between reading it and submitting is reported withdrawn and not submitted", () => {
  assert.deepEqual(run(...ON, mine(grant(1)), { type: "confirmed", ok: false }).effects, [report(5_000_002, { done: 1, outcome: "withdrawn" })]);
});

test("a grant from an earlier call (a stale epoch) is ignored", () => {
  assert.deepEqual(run(...ON, mine(grant(1, "old words", EPOCH - 1))).effects, []);
});

test("a dropped or failed submit is reported for the server to retry, with one toast", () => {
  for (const outcome of ["dropped", "threw"]) {
    const r = run(...ON, mine(grant(1)), { type: "confirmed", ok: true }, { type: "settled", n: 1, outcome, reason: "a turn is running" });
    assert.deepEqual(r.effects, [report(5_000_002, { done: 1, outcome }), { type: "toast", text: "voice-buddy couldn't hand what you said to Claude (a turn is running)" }], outcome);
  }
});

test("a new call (another epoch) starts counting grants again", () => {
  const next = { type: "seen", at: 7_000_000, call: { epoch: EPOCH + 1, owner: "mine" }, grant: null, last: null };
  const r = run(...ON, mine(grant(3)), { type: "confirmed", ok: true }, { type: "settled", n: 3, outcome: "entered" }, START, next);
  assert.deepEqual(r.effects, [{ type: "report", report: { epoch: EPOCH + 1, seq: 7_000_000, turn: "idle", taking: null, done: 0, outcome: null } }]);
});

test("after a failed submit, a call that ended or moved away turns delivery off", () => {
  const failed = [...ON, mine(grant(1)), { type: "confirmed", ok: true }, { type: "settled", n: 1, outcome: "threw", reason: "x" }];
  for (const call of [null, { epoch: EPOCH, owner: "other" }]) {
    assert.deepEqual(run(...failed, { type: "seen", at: 1, call, grant: null, last: null }).state.call, "off", JSON.stringify(call));
  }
});

test("after a reload mid-take the grant it was taking is never submitted again: reported unknown for the server", () => {
  const reloaded = run(START, mine(grant(1), report(4, { taking: 1 }).report));
  assert.deepEqual(reloaded.effects, [report(5_000_000, { done: 1, outcome: "unknown" })]);
  assert.deepEqual(run(START, mine(grant(1), report(4, { taking: 1 }).report), mine(grant(1))).effects, [], "and not on later beats");
  const finished = run(START, mine(grant(2), report(4, { taking: 1, done: 1, outcome: "entered" }).report));
  assert.deepEqual(finished.effects.at(-1), { type: "confirm", n: 2 }, "a newer grant still runs");
});

test("a settle for a job already settled (a submit that resolved after its timeout) changes nothing", () => {
  const timedOut = [...ON, mine(grant(1)), { type: "confirmed", ok: true }, { type: "settled", n: 1, outcome: "unknown", reason: "x" }];
  assert.deepEqual(run(...timedOut).effects[0], report(5_000_002, { done: 1, outcome: "unknown" }));
  assert.deepEqual(run(...timedOut, mine(grant(2)), { type: "settled", n: 1, outcome: "entered" }).state.job?.n, 2, "grant 2's job is untouched");
});

test("a traced step holds no words: a grant, its submit and a failed submit's toast, as enums and numbers", () => {
  const steps = [];
  let state = initial;
  const SAID = "use the other branch";
  for (const event of [
    START,
    mine(),
    { type: "turn.start", agentId: "sub" },
    mine(grant(1, SAID)),
    { type: "confirmed", ok: true },
    { type: "settled", n: 1, outcome: "threw", reason: `could not submit ${SAID}` },
    { type: "turn.complete" },
    { type: "call.end" },
  ]) {
    const r = step(state, event);
    steps.push(trace(event, r.effects));
    state = r.state;
  }
  assert.deepEqual(steps[3], {
    event: { type: "seen", owner: "mine", epoch: EPOCH, grant: 1 },
    effects: [{ type: "report", seq: 5_000_001, turn: "idle", taking: 1, done: 0, outcome: null }, { type: "confirm", n: 1 }],
  });
  assert.deepEqual(steps[4], { event: { type: "confirmed", ok: true }, effects: [{ type: "submit", n: 1 }] });
  assert.deepEqual(steps[5].event, { type: "settled", outcome: "threw" });
  assert.equal(steps[5].effects[0].outcome, "threw", "the settle reached the job");
  assert.deepEqual(steps[2].event, { type: "turn.start", subagent: true });
  assert.doesNotMatch(JSON.stringify(steps), /branch|sub"/);
  // The server's allowlist is built from the tables: every string traced must be in them, every field listed.
  for (const [table, rows] of [
    [EVENT_STRINGS, steps.map((s) => s.event)],
    [EFFECT_STRINGS, steps.flatMap((s) => s.effects)],
  ]) {
    for (const row of rows) {
      assert.ok(row.type in table, `${row.type} has a table entry`);
      for (const [k, v] of Object.entries(row)) {
        assert.ok(TRACE_FIELDS.includes(k), `${k} is a traced field`);
        if (k !== "type" && typeof v === "string") assert.ok(table[row.type][k]?.includes(v), `${row.type}.${k} allows ${v}`);
      }
    }
  }
});
