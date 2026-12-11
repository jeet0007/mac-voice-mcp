// The voice-mode files the server and the hook read and write, with Node. Names: ./voice-paths.mjs. See docs/specs/voice-mode.md.
import { readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as paths from "./voice-paths.mjs";

export { callFile, inboxDir, levelsFile, listeningFile, muteFile, permissionFile, phaseFile, stopFile, voiceModeDir } from "./voice-paths.mjs";

/** Everything voice-mcp keeps lives under this folder. */
export const cacheRoot = ({ VOICE_MCP_CACHE_DIR, XDG_CACHE_HOME } = process.env) =>
  paths.cacheRoot({ VOICE_MCP_CACHE_DIR, XDG_CACHE_HOME, HOME: os.homedir() });

/** Inbox entries older than this are stale and never delivered. */
export const INBOX_MAX_AGE_MS = 15 * 60_000;

/** The file's JSON, or null when it's missing or unreadable. */
export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // exists, owned by someone else
  }
}

/** Take everything waiting in the inbox (oldest first), removing it. Stale entries are dropped. */
export function takeInbox(dir, now = Date.now()) {
  let names;
  try {
    names = readdirSync(paths.inboxDir(dir)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const file = path.join(paths.inboxDir(dir), name);
    // Claim it first: the server and every session's hook drain this inbox, and only one rename wins.
    const claimed = `${file}.${process.pid}.taken`;
    try {
      renameSync(file, claimed);
    } catch {
      continue;
    }
    const entry = readJson(claimed);
    if (typeof entry?.text === "string" && now - entry.at < INBOX_MAX_AGE_MS) out.push(entry);
    rmSync(claimed, { force: true });
  }
  return out;
}
