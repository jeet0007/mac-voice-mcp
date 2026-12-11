export function cacheRoot(env: {
  VOICE_MCP_CACHE_DIR?: string | undefined;
  XDG_CACHE_HOME?: string | undefined;
  HOME?: string | undefined;
}): string | undefined;
export function voiceModeDir(root: string): string;
export function listeningFile(dir: string): string;
export function callFile(dir: string): string;
export function muteFile(dir: string): string;
export function levelsFile(dir: string): string;
export function permissionFile(dir: string): string;
export function stopFile(dir: string): string;
export function phaseFile(dir: string): string;
export function sessionName(session: string): string;
export function mailbox(dir: string, session: string): string;
export function mailInbox(dir: string, session: string): string;
export function grantFile(dir: string, session: string): string;
export function buddyFile(dir: string, session: string): string;
