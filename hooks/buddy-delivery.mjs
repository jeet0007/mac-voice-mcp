// When Voice Buddy hands what the user says on a call to idle Claude: a pure step function that
// hooks/register.tsx feeds events and whose effects it runs. See docs/specs/voice-buddy.md.

export const initial = { call: "off", mainTurn: false, delivering: false };

const none = (state) => ({ state, effects: [] });
const released = (state) => ({ ...state, delivering: false });

export function step(state, event) {
  switch (event.type) {
    case "call.start":
      return { state: { ...state, call: "unbound" }, effects: [{ type: "watch" }] };
    case "call.end":
      return none({ ...state, call: "off" });
    case "turn.start":
      return none({ ...state, mainTurn: true });
    case "turn.complete":
      return none({ ...state, mainTurn: false });
    case "poll":
      if (state.call === "off" || state.call === "broken" || state.mainTurn || state.delivering) return none(state);
      // Taken before the shell's first await, so a poll that starts while this one waits on the disk skips.
      return { state: { ...state, delivering: true }, effects: [{ type: "check" }] };
    case "call.seen":
      if (state.call === "broken" && (event.owner === "none" || event.owner === "other")) return none({ ...state, call: "off" });
      if (!state.delivering) return none(state);
      if (state.call === "off" || event.owner === "none" || event.owner === "other") return none({ ...released(state), call: "off" });
      if (event.owner === "unbound") return none({ ...released(state), call: "unbound" });
      return { state: { ...state, call: "mine" }, effects: [{ type: "submit" }] };
    case "submit.settled":
      if (event.outcome === "ok" || event.outcome === "skipped") return none(released(state));
      return {
        state: { ...released(state), call: state.call === "off" ? "off" : "broken" },
        effects: [
          { type: "restore" },
          { type: "toast", text: `voice-buddy can't pass on what you say while Claude is idle (${event.reason}); Claude hears it at its next tool call or listen` },
        ],
      };
  }
}
