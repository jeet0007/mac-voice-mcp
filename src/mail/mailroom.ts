// The user's words on disk and in this server's memory: each goes to one window's mailbox. See docs/specs/mailboxes.md.
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as files from "../../hooks/voice-files.mjs";
import { flightEvent } from "../flight.js";
import { ownSessionId, voiceModeDir } from "../state/voice-mode.js";
import type { Taker } from "./types.js";

export type Entry = files.InboxEntry;

export const MAX_CHARS = 1000;
/** A Voice Buddy claim older than this, by its entry's time, is stuck (its mod crashed or was turned off). */
const STUCK_CLAIM_MS = files.INBOX_MAX_AGE_MS + 60_000;

// Words no window is named for yet: this server's own say, listen and speak_and_listen take them.
let held: Entry[] = [];

const entry = (text: string, at: number): Entry => ({ text: text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}…` : text, at });

/** A folder only this account can list or read, also when an older version or the mod made it. */
function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function deliver(to: string, entries: readonly Entry[]): void {
  const dir = voiceModeDir();
  privateDir(files.mailbox(dir, to));
  privateDir(files.mailInbox(dir, to));
  for (const e of entries) {
    // The name never comes from the text. Written under a name no taker matches, so none reads half of it.
    const name = `${e.at}-${Math.random().toString(36).slice(2, 8)}.json`;
    const tmp = path.join(files.mailInbox(dir, to), `.${name}.tmp`);
    writeFileSync(tmp, JSON.stringify(e), { mode: 0o600, flag: "wx" });
    renameSync(tmp, path.join(files.mailInbox(dir, to), name));
  }
}

/** Leave what the user said for `to`'s window, or with this server while no window is named. */
export function post(text: string, to: string | null, at = Date.now()): void {
  flightEvent("mail.post", { to }, null);
  if (to) deliver(to, [entry(text, at)]);
  else held.push(entry(text, at));
}

/** Everything left for this server's window, oldest first, taken once. */
export function take(by: Taker, own = ownSessionId(), now = Date.now()): Entry[] {
  const all = held.splice(0);
  const mine = all.filter((e) => now - e.at < files.INBOX_MAX_AGE_MS);
  const out = [...mine, ...(own ? files.takeMailbox(voiceModeDir(), own, now) : [])].sort((a, b) => a.at - b.at);
  if (out.length || all.length) flightEvent("mail.take", { by, count: out.length, oldestMs: out.length ? now - out[0].at : null, stale: all.length - mine.length }, null);
  return out;
}

/** Words in the mailbox, or claimed by Voice Buddy and not yet handed to Claude (a stuck claim doesn't count). */
function hasMail(session: string, now = Date.now()): boolean {
  const inbox = files.mailInbox(voiceModeDir(), session);
  try {
    return readdirSync(inbox).some((n) => n.endsWith(".json") || (n.endsWith(files.BUDDY_CLAIM) && now - statSync(path.join(inbox, n)).mtimeMs < STUCK_CLAIM_MS));
  } catch {
    return false;
  }
}

/** A call's mail: its words go to the window holding the call, once call.json names one. */
export class CallMail {
  private holder: string | null = null;

  /** Words not yet handed to Claude: held here, or in the holder's mailbox. */
  get waiting(): boolean {
    return held.length > 0 || (this.holder !== null && hasMail(this.holder));
  }

  post(text: string, at = Date.now()): void {
    held.push(entry(text, at));
    if (this.holder) deliver(this.holder, held.splice(0));
  }

  /** `holder`: the session call.json names now. */
  poll(holder: string | null): void {
    if (holder === this.holder) return;
    this.holder = holder;
    if (!holder) return;
    if (held.length) deliver(holder, held.splice(0));
    else privateDir(files.mailbox(voiceModeDir(), holder)); // its folder, before any words
  }

  // As before mailboxes: what wasn't handed over when the call ends is discarded.
  close(): void {
    held = [];
    if (!this.holder) return;
    files.takeMailbox(voiceModeDir(), this.holder);
    const inbox = files.mailInbox(voiceModeDir(), this.holder);
    try {
      for (const n of readdirSync(inbox)) if (n.endsWith(files.BUDDY_CLAIM)) rmSync(path.join(inbox, n), { force: true });
    } catch {
      /* no mailbox */
    }
  }
}
