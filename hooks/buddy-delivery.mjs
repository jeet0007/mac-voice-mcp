// Voice Buddy on a call: claims the words in this window's mailbox while Claude is idle and hands them over.
// A pure step function that hooks/register.tsx feeds events and whose effects it runs. See docs/specs/voice-buddy.md.

/** How long a submit may take before its words go back to the mailbox, marked may-repeat. */
export const SUBMIT_TIMEOUT_MS = 30_000;
/** Failed submits on one call before idle delivery stops for it, leaving the words to the hook and listen. */
export const MAX_DROPS = 2;

export const initial = { call: "off", epoch: null, mainTurn: false, job: null, n: 0, drops: 0 };

const none = (state) => ({ state, effects: [] });
const failed = (reason, last) => `voice-buddy couldn't hand what you said to Claude (${reason})${last ? ". Claude gets it at its next tool call or listen." : ""}`;

export function step(state, event) {
  switch (event.type) {
    case "call.start":
      return { state: { ...state, call: "on", epoch: null, drops: 0 }, effects: [{ type: "watch" }] };
    case "call.end":
      return none({ ...state, call: "off", epoch: null });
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
  if (!call || call.owner === "other") return none({ ...state, call: "off", epoch: null });
  if (call.owner === "unbound") return none(state);
  const s = state.epoch === call.epoch ? state : { ...state, epoch: call.epoch };
  if (!waiting || s.mainTurn || s.job || s.drops >= MAX_DROPS) return none(s);
  const n = s.n + 1;
  return { state: { ...s, n, job: { n, epoch: s.epoch } }, effects: [{ type: "claim", n }] };
}

function settled(state, { n, outcome, reason }) {
  const job = state.job;
  if (job?.n !== n) return none(state);
  const s = { ...state, job: null };
  if (outcome === "empty") return none(s);
  // Handed over, or words from an earlier call once a new one is on: either way they leave the mailbox.
  // A hang-up or a move (epoch null) is not a new call: the outcome decides, so nothing is lost.
  const earlier = state.epoch !== null && job.epoch !== state.epoch;
  if (outcome === "entered" || earlier) return { state: s, effects: [{ type: "finish", n }] };
  if (outcome === "moved") return { state: s, effects: [{ type: "putBack", n, mayRepeat: false }] };
  if (outcome === "unknown") return { state: s, effects: [{ type: "putBack", n, mayRepeat: true }, { type: "toast", text: failed(reason, false) }] };
  const drops = s.drops + 1;
  return { state: { ...s, drops }, effects: [{ type: "putBack", n, mayRepeat: false }, { type: "toast", text: failed(reason, drops >= MAX_DROPS) }] };
}
