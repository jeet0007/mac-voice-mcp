// Types for hooks/voice-files.mjs, so src/ can import it.
export { callFile, inboxDir, levelsFile, listeningFile, muteFile, permissionFile, phaseFile, stopFile, voiceModeDir } from "./voice-paths.mjs";
export interface InboxEntry {
  text: string;
  at: number;
}
export function cacheRoot(env?: NodeJS.ProcessEnv): string;
export const INBOX_MAX_AGE_MS: number;
export function readJson(file: string): unknown;
export function isAlive(pid: number): boolean;
export function takeInbox(dir: string, now?: number): InboxEntry[];
