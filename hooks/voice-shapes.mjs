// What the server, the hook and the mod share as values: the voice-mode files parsed once at the read, voice-mcp's tool inputs, caught errors. Node-free for the mod. See docs/specs/mailboxes.md.

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const sessionOf = (raw) => (typeof raw.session === "string" && raw.session ? raw.session : null);

export function parseEntry(raw) {
  if (!isObject(raw) || typeof raw.text !== "string" || !Number.isFinite(raw.at)) return null;
  return { text: raw.text, at: raw.at };
}

export function parseCall(raw) {
  if (!isObject(raw)) return null;
  return {
    pid: Number.isInteger(raw.pid) ? raw.pid : null,
    session: sessionOf(raw),
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : null,
    movingTo: Number.isInteger(raw.movingTo) ? raw.movingTo : null,
  };
}

/** listening.state and stop: when, and for which window. */
export function parseMark(raw) {
  if (!isObject(raw) || !Number.isFinite(raw.at)) return null;
  return { at: raw.at, session: sessionOf(raw) };
}

export function parsePhase(raw) {
  return isObject(raw) && typeof raw.phase === "string" && raw.phase ? raw.phase : null;
}

/** speak_and_listen's input: only listen: false turns the mic off. */
export function parseSpeakArgs(raw) {
  return { listen: !(isObject(raw) && raw.listen === false) };
}

export function parseCallArgs(raw) {
  const action = isObject(raw) ? raw.action : undefined;
  return { action: action === "start" || action === "end" ? action : null };
}

export const errorMessage = (e) => (e instanceof Error ? e.message : String(e));
export const toError = (e) => (e instanceof Error ? e : new Error(String(e)));
