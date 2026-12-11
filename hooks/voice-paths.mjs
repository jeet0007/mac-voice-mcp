// Where voice-mcp's shared files live, for the server, the hook and the mod. See docs/specs/voice-mode.md.

/**
 * The cache folder from these environment values, or undefined with none of them set.
 * The mod passes what $.env.get returns, and Node passes process.env with HOME = os.homedir().
 */
export function cacheRoot({ VOICE_MCP_CACHE_DIR, XDG_CACHE_HOME, HOME }) {
  const base = XDG_CACHE_HOME || (HOME ? `${HOME}/.cache` : undefined);
  return VOICE_MCP_CACHE_DIR?.trim() || (base && `${base}/mac-voice-mcp`);
}

export const voiceModeDir = (root) => `${root}/voice-mode`;
export const listeningFile = (dir) => `${dir}/listening.state`;
export const callFile = (dir) => `${dir}/call.json`;
export const muteFile = (dir) => `${dir}/mute`;
export const levelsFile = (dir) => `${dir}/levels`;
export const permissionFile = (dir) => `${dir}/permission`;
export const stopFile = (dir) => `${dir}/stop`;
export const phaseFile = (dir) => `${dir}/phase.json`;

/** A session id as a file or folder name: never a path, at most 100 characters. */
export const sessionName = (session) => String(session).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100);
/** One window's mailbox: only the server writes words into it. See docs/specs/mailboxes.md. */
export const mailbox = (dir, session) => `${dir}/sessions/${sessionName(session)}`;
export const mailInbox = (dir, session) => `${mailbox(dir, session)}/inbox`;
/** Voice Buddy's claim on a mailbox entry: `<entry>.json` + this. Only this window's Voice Buddy uses it. */
export const BUDDY_CLAIM = ".buddy.taken";
/** Mailbox entries older than this are stale and never delivered. */
export const INBOX_MAX_AGE_MS = 15 * 60_000;
