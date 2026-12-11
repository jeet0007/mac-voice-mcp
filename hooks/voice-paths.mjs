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
export const inboxDir = (dir) => `${dir}/inbox`;
export const callFile = (dir) => `${dir}/call.json`;
export const muteFile = (dir) => `${dir}/mute`;
export const levelsFile = (dir) => `${dir}/levels`;
export const permissionFile = (dir) => `${dir}/permission`;
export const stopFile = (dir) => `${dir}/stop`;
export const phaseFile = (dir) => `${dir}/phase.json`;
