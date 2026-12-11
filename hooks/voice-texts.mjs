// What the model reads from the plugin's hook and mod. src/texts.ts re-exports it. See docs/specs/voice-mode.md.

export const STOP_REASON =
  "You're in a voice conversation with the user, and they may be away from the screen. " +
  "Reply by calling speak_and_listen, not with a text-only message. " +
  "If the conversation is over (the user said stop, or you're done), say a short goodbye with " +
  "speak_and_listen and listen: false. That ends voice mode.";

/** "use main", then (only your name: they want to talk) */
export const saidByVoice = (texts) => texts.map((t) => (t ? `"${t}"` : "(only your name: they want to talk)")).join(", then ");

export function interjectionReason(texts, { call = false } = {}) {
  return (
    `While you were working, the user said by voice: ${saidByVoice(texts)}. ` +
    "Take it into account now: adjust what you're doing if it changes the plan. " +
    `Briefly acknowledge it by voice at your next natural pause (${call ? "say" : "speak_and_listen"}), not in a separate turn right away unless they asked a question.`
  );
}

/** Added to the call start result in a window where the mod hands idle Claude what the user says. */
export const IDLE_DELIVERY_NOTE =
  "Voice Buddy is on in this window: whatever the user says on the call while you are idle is handed to you " +
  "as a new message from them. So end your turns normally and do not call listen to wait for them.";

/** Before words Voice Buddy may have handed over already: it lost track of them in a reload or a hung submit. */
export const MAY_REPEAT_NOTE = "(voice-mcp note: this may repeat a message you already got from the user; don't act on it twice) ";
