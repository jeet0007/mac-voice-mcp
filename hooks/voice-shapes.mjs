// The shared voice-mode files as values: parsed once at the read, Node-free for the mod. See docs/specs/mailboxes.md.

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseEntry(raw) {
  if (!isObject(raw) || typeof raw.text !== "string" || !Number.isFinite(raw.at)) return null;
  return { text: raw.text, at: raw.at };
}

export function parseCall(raw) {
  if (!isObject(raw)) return null;
  return {
    session: typeof raw.session === "string" && raw.session ? raw.session : null,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : null,
  };
}
