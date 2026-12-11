// The voice-mode state folder the server shares with the plugin hook and Voice Buddy. See docs/specs/voice-mode.md.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as files from "../../hooks/voice-files.mjs";
import { CONFIG } from "../config.js";

export { cacheRoot, isAlive, readJson } from "../../hooks/voice-files.mjs";

export const voiceModeDir = () => files.voiceModeDir(CONFIG.cacheDir);
export const stopFile = (root = CONFIG.cacheDir) => files.stopFile(files.voiceModeDir(root));

export const callFile = () => files.callFile(voiceModeDir());
export const muteFile = () => files.muteFile(voiceModeDir());
export const permissionFile = () => files.permissionFile(voiceModeDir());
export const levelsFile = () => files.levelsFile(voiceModeDir());

let ownSession: string | null = null;
export const setOwnSession = (session: unknown): void => {
  if (typeof session === "string" && session) ownSession = session;
};
/** This server's window, once the hook has named it (in call.json or listening.state). */
export const ownSessionId = (): string | null => ownSession;

export function stopRequestedSince(since: number, mine: string | null = ownSession): boolean {
  const stop = files.readJson(stopFile()) as { at?: unknown; session?: unknown } | null;
  if (typeof stop?.at !== "number" || stop.at < since) return false;
  if (typeof stop.session !== "string" || !stop.session || !mine) return true;
  return stop.session === mine;
}

export function showPhase(phase: string | null): void {
  if (!CONFIG.phaseFile) return;
  const file = files.phaseFile(voiceModeDir());
  try {
    if (phase === null) rmSync(file, { force: true });
    else {
      mkdirSync(voiceModeDir(), { recursive: true });
      writeFileSync(file, JSON.stringify({ phase, at: Date.now() }));
    }
  } catch {
    // the band is optional
  }
}

export function readListening(): { at: number; session?: unknown } | null {
  const mark = files.readJson(files.listeningFile(voiceModeDir())) as { at?: unknown; session?: unknown } | null;
  const at = mark?.at;
  return typeof at === "number" ? { at, session: mark?.session } : null;
}
