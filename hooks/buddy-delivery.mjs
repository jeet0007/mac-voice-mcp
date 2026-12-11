// Voice Buddy on a call: reports Claude's turn to the server and runs the grants it hands this window.
// A pure step function that hooks/register.tsx feeds events and whose effects it runs. See docs/specs/voice-buddy.md.

/** How long a submit may take before its words go back to the server, marked may-repeat. */
export const SUBMIT_TIMEOUT_MS = 30_000;

export const initial = { call: "off", epoch: null, mainTurn: false, job: null, done: 0, outcome: null, seq: 0 };

const none = (state) => ({ state, effects: [] });

/** The whole report the server reads from buddy.json, numbered past every earlier one. */
function report(state, at = 0, effects = []) {
  if (state.call !== "on" || state.epoch === null) return { state, effects };
  const s = { ...state, seq: Math.max(at, state.seq + 1) };
  const r = { epoch: s.epoch, seq: s.seq, turn: s.mainTurn ? "busy" : "idle", taking: s.job?.n ?? null, done: s.done, outcome: s.outcome };
  return { state: s, effects: [{ type: "report", report: r }, ...effects] };
}

export function step(state, event) {
  switch (event.type) {
    case "call.start":
      return { state: { ...state, call: "on", epoch: null }, effects: [{ type: "watch" }] };
    case "call.end":
      return none({ ...state, call: "off", epoch: null });
    case "turn.start":
    case "turn.complete":
      // Only the main loop's turns count: a subagent's run inside one doesn't change who hears the user.
      return event.agentId ? none(state) : report({ ...state, mainTurn: event.type === "turn.start" });
    case "seen":
      return seen(state, event);
    case "confirmed": {
      const job = state.job;
      if (!job) return none(state);
      if (event.ok) return { state, effects: [{ type: "submit", n: job.n, text: job.text }] };
      return report({ ...state, job: null, done: job.n, outcome: "withdrawn" });
    }
    case "settled": {
      const job = state.job;
      if (job?.n !== event.n) return none(state);
      if (job.epoch !== state.epoch) return none({ ...state, job: null });
      const toast = event.outcome === "entered" ? [] : [{ type: "toast", text: `voice-buddy couldn't hand what you said to Claude (${event.reason})` }];
      const r = report({ ...state, job: null, done: job.n, outcome: event.outcome });
      return { state: r.state, effects: [...r.effects, ...toast] };
    }
  }
}

function seen(state, { at, call, grant, last }) {
  if (state.call !== "on") return none(state);
  if (!call || call.owner === "other") return none({ ...state, call: "off", epoch: null });
  if (call.owner === "unbound") return none(state);
  let r = { state, effects: [] };
  if (state.epoch !== call.epoch) {
    const prior = last?.epoch === call.epoch ? last : null;
    // A grant it was taking before a reload: it may have been submitted, so never again; the server decides.
    const lost = !state.job && prior?.taking != null && prior.taking > prior.done ? prior.taking : null;
    const done = lost ?? prior?.done ?? 0;
    const outcome = lost ? "unknown" : (prior?.outcome ?? null);
    r = report({ ...state, epoch: call.epoch, done, outcome, seq: Math.max(state.seq, prior?.seq ?? 0) }, at);
  }
  const s = r.state;
  if (!grant || grant.epoch !== s.epoch || grant.n <= s.done || s.job) return r;
  const after = s.mainTurn
    ? report({ ...s, done: grant.n, outcome: "busy" })
    : report({ ...s, job: { n: grant.n, text: grant.text, epoch: s.epoch } }, 0, [{ type: "confirm", n: grant.n }]);
  return { state: after.state, effects: [...r.effects, ...after.effects] };
}

// --- With the flight recorder on: each step as numbers and enums, for the server's log ---

const OUTCOMES = ["entered", "busy", "dropped", "threw", "withdrawn", "unknown"];

/** The strings a traced step may carry. The server's allowlist is built from these tables. */
export const EVENT_STRINGS = {
  "call.start": {},
  "call.end": {},
  "turn.start": {},
  "turn.complete": {},
  seen: { owner: ["mine", "other", "unbound"] },
  confirmed: {},
  settled: { outcome: ["entered", "dropped", "threw", "unknown"] },
};
export const EFFECT_STRINGS = {
  watch: {},
  report: { turn: ["idle", "busy"], outcome: OUTCOMES },
  confirm: {},
  submit: {},
  toast: {},
};
/** Every field a traced step may carry; the server reads no other. */
export const TRACE_FIELDS = ["type", "subagent", "owner", "epoch", "grant", "ok", "outcome", "n", "seq", "turn", "taking", "done"];
/** How many traced steps buddy.json keeps. */
export const TRACE_RING = 20;

const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** One step without the user's words: no grant text, no submit text, no toast, no failure reason. */
export function trace(event, effects) {
  return {
    event: defined({
      type: event.type,
      subagent: event.type === "turn.start" || event.type === "turn.complete" ? Boolean(event.agentId) : undefined,
      owner: event.call?.owner,
      epoch: event.call?.epoch,
      grant: event.grant?.n,
      ok: event.ok,
      outcome: event.outcome,
    }),
    effects: effects.map((fx) => defined({ type: fx.type, n: fx.n, ...(fx.report && { seq: fx.report.seq, turn: fx.report.turn, taking: fx.report.taking, done: fx.report.done, outcome: fx.report.outcome }) })),
  };
}
