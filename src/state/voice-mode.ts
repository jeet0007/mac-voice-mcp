// The voice-mode state folder the server shares with the plugin hook and Voice Buddy. See docs/specs/voice-mode.md.
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as files from "../../hooks/voice-files.mjs";
import { parseCall, parseMark, type Mark } from "../../hooks/voice-shapes.mjs";
import { CONFIG } from "../config.js";

export { cacheRoot, isAlive, readJson } from "../../hooks/voice-files.mjs";

export const voiceModeDir = () => files.voiceModeDir(CONFIG.cacheDir);
export const stopFile = (root = CONFIG.cacheDir) => files.stopFile(files.voiceModeDir(root));

export const callFile = () => files.callFile(voiceModeDir());

interface CallFile {
  pid: number;
  startedAt: number;
  duplex?: "full" | "half";
  session?: string;
  movingTo?: number;
}

// Write then rename: the call, the hook and Voice Buddy poll this file and must never read half of it.
export function writeCall(call: CallFile): void {
  mkdirSync(voiceModeDir(), { recursive: true });
  const tmp = `${callFile()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(call));
  renameSync(tmp, callFile());
}

/** Another window's call holds the mic: ask it to move here. It hands call.json over as it lets go. */
export function askCallToMove(): void {
  const call = parseCall(files.readJson(callFile()));
  if (!call?.pid || call.startedAt === null || call.pid === process.pid || call.movingTo === process.pid) return;
  writeCall({ pid: call.pid, startedAt: call.startedAt, ...(call.session && { session: call.session }), movingTo: process.pid });
}
export const muteFile = () => files.muteFile(voiceModeDir());
export const permissionFile = () => files.permissionFile(voiceModeDir());
export const levelsFile = () => files.levelsFile(voiceModeDir());

let ownSession: string | null = null;
export const setOwnSession = (session: string | null): void => {
  if (session) ownSession = session;
};
/** This server's window, once the hook has named it (in call.json or listening.state). */
export const ownSessionId = (): string | null => ownSession;

export function stopRequestedSince(since: number, mine: string | null = ownSession): boolean {
  const stop = parseMark(files.readJson(stopFile()));
  if (!stop || stop.at < since) return false;
  if (!stop.session || !mine) return true;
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

export const readListening = (): Mark | null => parseMark(files.readJson(files.listeningFile(voiceModeDir())));
