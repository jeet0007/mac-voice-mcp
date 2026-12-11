// Types for hooks/voice-files.mjs, so src/ can import it.
import type { Entry } from "./voice-shapes.mjs";
export { BUDDY_CLAIM, callFile, INBOX_MAX_AGE_MS, levelsFile, listeningFile, mailbox, mailInbox, muteFile, permissionFile, phaseFile, sessionName, stopFile, voiceModeDir } from "./voice-paths.mjs";
export function cacheRoot(env?: NodeJS.ProcessEnv): string;
export function readJson(file: string): unknown;
export function isAlive(pid: number): boolean;
export function takeMailbox(dir: string, session: string, now?: number): Entry[];
