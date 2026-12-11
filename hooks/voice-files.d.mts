// Types for hooks/voice-files.mjs, so src/ can import it.
export { BUDDY_CLAIM, callFile, INBOX_MAX_AGE_MS, levelsFile, listeningFile, mailbox, mailInbox, muteFile, permissionFile, phaseFile, sessionName, stopFile, voiceModeDir } from "./voice-paths.mjs";
export interface InboxEntry {
  text: string;
  at: number;
}
export function cacheRoot(env?: NodeJS.ProcessEnv): string;
export function readJson(file: string): unknown;
export function isAlive(pid: number): boolean;
export function takeMailbox(dir: string, session: string, now?: number): InboxEntry[];
