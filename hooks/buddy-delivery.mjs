// A pure step function that hooks/register.tsx feeds events and whose effects it runs. See docs/specs/voice-buddy.md.

export const SUBMIT_TIMEOUT_MS = 30_000;
export const MAX_FAILURES = 2;

export const initial = { call: "off", callStartedAt: null, mainTurn: false, job: null, n: 0, failures: 0 };

const none = (state) => ({ state, effects: [] });
const failed = (reason, last) => `voice-buddy couldn't hand what you said to Claude (${reason})${last ? ". Claude gets it at its next tool call or listen." : ""}`;

export function step(state, event) {
  switch (event.type) {
    case "call.start":
      return { state: { ...state, call: "on", callStartedAt: null, failures: 0 }, effects: [{ type: "watch" }] };
    case "call.end":
      return none({ ...state, call: "off", callStartedAt: null });
    case "turn.start":
    case "turn.complete":
      // Only the main loop's turns count: a subagent's run inside one doesn't change who hears the user.
      return event.agentId ? none(state) : none({ ...state, mainTurn: event.type === "turn.start" });
    case "seen":
      return seen(state, event);
    case "settled":
      return settled(state, event);
  }
}

function seen(state, { call, waiting }) {
  if (state.call !== "on") return none(state);
  if (!call || call.owner === "other") return none({ ...state, call: "off", callStartedAt: null });
  if (call.owner === "unbound") return none(state);
  const s = state.callStartedAt === call.startedAt ? state : { ...state, callStartedAt: call.startedAt };
  if (!waiting || s.mainTurn || s.job || s.failures >= MAX_FAILURES) return none(s);
  const n = s.n + 1;
  return { state: { ...s, n, job: { n, callStartedAt: s.callStartedAt } }, effects: [{ type: "claim", n }] };
}

function settled(state, { n, outcome, reason }) {
  const job = state.job;
  if (job?.n !== n) return none(state);
  const s = { ...state, job: null };
  if (outcome === "empty") return none(s);
  if (outcome === "entered" || newCallBegan(state, job)) return { state: s, effects: [{ type: "finish", n }] };
  if (outcome === "moved") return { state: s, effects: [{ type: "putBack", n, mayRepeat: false }] };
  if (outcome === "unknown") return { state: s, effects: [{ type: "putBack", n, mayRepeat: true }, { type: "toast", text: failed(reason, false) }] };
  const failures = s.failures + 1;
  return { state: { ...s, failures }, effects: [{ type: "putBack", n, mayRepeat: false }, { type: "toast", text: failed(reason, failures >= MAX_FAILURES) }] };
}

/** A hang-up or a move clears callStartedAt; only a new call here sets a different one. */
const newCallBegan = (state, job) => state.callStartedAt !== null && job.callStartedAt !== state.callStartedAt;
