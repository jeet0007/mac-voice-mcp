// The voice-mode files the server and the hook read and write, with Node. Names: ./voice-paths.mjs. See docs/specs/voice-mode.md.
import { readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as paths from "./voice-paths.mjs";
import { parseEntry } from "./voice-shapes.mjs";

export { BUDDY_CLAIM, callFile, INBOX_MAX_AGE_MS, levelsFile, listeningFile, mailbox, mailInbox, muteFile, permissionFile, phaseFile, sessionName, stopFile, voiceModeDir } from "./voice-paths.mjs";

/** Everything voice-mcp keeps lives under this folder. */
export const cacheRoot = ({ VOICE_MCP_CACHE_DIR, XDG_CACHE_HOME } = process.env) =>
  paths.cacheRoot({ VOICE_MCP_CACHE_DIR, XDG_CACHE_HOME, HOME: os.homedir() });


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

/** Take everything waiting in this session's mailbox (oldest first), removing it. Stale entries are dropped. */
export function takeMailbox(dir, session, now = Date.now()) {
  const inbox = paths.mailInbox(dir, session);
  let names;
  try {
    names = readdirSync(inbox).sort();
  } catch {
    return [];
  }
  for (const name of names.filter((n) => n.endsWith(".taken"))) {
    const file = path.join(inbox, name);
    try {
      if (now - statSync(file).mtimeMs >= paths.INBOX_MAX_AGE_MS) rmSync(file, { force: true });
    } catch {}
  }
  names = names.filter((n) => n.endsWith(".json"));
  const out = [];
  for (const name of names) {
    const file = path.join(inbox, name);
    const claimed = `${file}.${process.pid}.taken`;
    try {
      renameSync(file, claimed);
    } catch {
      continue;
    }
    const entry = parseEntry(readJson(claimed));
    if (entry && now - entry.at < paths.INBOX_MAX_AGE_MS) out.push(entry);
    rmSync(claimed, { force: true });
  }
  return out;
}
