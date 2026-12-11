// Names the flight recorder allows for a call's mail. See docs/specs/mailboxes.md.

/** Who took a batch of words in this server. The hook and Voice Buddy are the other takers. */
export const TAKERS = ["say", "listen", "speak_and_listen"] as const;
export type Taker = (typeof TAKERS)[number];

// Claude Code's session ids are UUIDs: a pattern no transcript can match.
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
