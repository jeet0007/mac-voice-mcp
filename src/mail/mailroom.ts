// The user's words on disk and in this server's memory, around the pure broker. See docs/specs/mailboxes.md.
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as files from "../../hooks/voice-files.mjs";
import { flightEvent, recordBuddy, recordMail } from "../flight.js";
import { ownSessionId, voiceModeDir } from "../state/voice-mode.js";
import { MAY_REPEAT_NOTE } from "../texts.js";
import { initial, step } from "./broker.js";
import type { MailEffect, MailEvent, MailState, Outcome, Report, Taker } from "./types.js";

export type Entry = files.InboxEntry;

export const MAX_CHARS = 1000;
const OUTCOMES: readonly Outcome[] = ["entered", "busy", "dropped", "threw", "withdrawn", "unknown"];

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
    // the name never comes from the text
    const file = path.join(files.mailInbox(dir, to), `${e.at}-${Math.random().toString(36).slice(2, 8)}.json`);
    writeFileSync(file, JSON.stringify(e), { mode: 0o600, flag: "wx" });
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

function hasMail(session: string): boolean {
  try {
    return readdirSync(files.mailInbox(voiceModeDir(), session)).some((n) => n.endsWith(".json"));
  } catch {
    return false;
  }
}

function parseReport(raw: unknown): Report | null {
  const r = raw as Partial<Record<keyof Report, unknown>> | null;
  if (typeof r?.epoch !== "number" || typeof r.seq !== "number" || typeof r.done !== "number" || (r.turn !== "idle" && r.turn !== "busy")) return null;
  const outcome = OUTCOMES.find((o) => o === r.outcome) ?? null;
  return { epoch: r.epoch, seq: r.seq, turn: r.turn, taking: typeof r.taking === "number" ? r.taking : null, done: r.done, outcome };
}

/** A call's mail: routes its words to the window holding it, and grants them to that window's Voice Buddy. */
export class CallMail {
  private state: MailState;
  private granted: Entry[] = [];
  private events: MailEvent[] = [];
  private draining = false;
  /** The last Voice Buddy step logged, per window. */
  private readonly traced = new Map<string, number>();

  constructor(
    private readonly epoch: number,
    private readonly announce: () => void,
  ) {
    this.state = initial(epoch);
  }

  /** Words not yet handed to Claude: held here, in the holder's mailbox, or granted and not yet entered. */
  get waiting(): boolean {
    return held.length > 0 || this.state.grant !== null || (this.state.holder !== null && hasMail(this.state.holder));
  }

  post(text: string, at = Date.now()): void {
    held.push(entry(text, at));
    this.dispatch({ type: "posted", at });
  }

  /** `holder`: the session call.json names now. */
  poll(holder: string | null, at = Date.now()): void {
    const raw = holder ? files.readJson(files.buddyFile(voiceModeDir(), holder)) : null;
    const report = parseReport(raw);
    if (holder && report?.epoch === this.epoch) this.traced.set(holder, recordBuddy(raw, this.traced.get(holder) ?? 0));
    this.dispatch({ type: "polled", at, holder, report, waiting: held.length > 0 || (holder !== null && hasMail(holder)) });
  }

  // As before mailboxes: what wasn't handed over when the call ends is discarded.
  close(): void {
    held = [];
    this.granted = [];
    const holder = this.state.holder;
    if (holder) files.takeMailbox(voiceModeDir(), holder);
    if (this.state.grant) rmSync(files.grantFile(voiceModeDir(), this.state.grant.to), { force: true });
  }

  private dispatch(event: MailEvent): void {
    this.events.push(event);
    if (this.draining) return;
    this.draining = true;
    try {
      for (let e = this.events.shift(); e; e = this.events.shift()) {
        const [next, effects] = step(this.state, e);
        recordMail(this.state, e, next, effects);
        this.state = next;
        for (const effect of effects) this.perform(effect, e.at);
      }
    } finally {
      this.draining = false;
    }
  }

  private perform(effect: MailEffect, at: number): void {
    const dir = voiceModeDir();
    switch (effect.type) {
      case "address":
        if (held.length) deliver(effect.to, held.splice(0));
        else privateDir(files.mailbox(dir, effect.to)); // buddy.json's folder, before any words
        return;
      case "grant": {
        this.granted = files.takeMailbox(dir, effect.to, at);
        if (this.granted.length) {
          const grant = { epoch: this.epoch, n: effect.n, text: this.granted.map((e) => e.text).join("\n"), at };
          const file = files.grantFile(dir, effect.to);
          const tmp = `${file}.${process.pid}.tmp`;
          writeFileSync(tmp, JSON.stringify(grant), { mode: 0o600 });
          renameSync(tmp, file); // Voice Buddy never reads half of it
        }
        return this.dispatch({ type: "granted", at, n: effect.n, count: this.granted.length });
      }
      case "withdraw":
        rmSync(files.grantFile(dir, effect.to), { force: true });
        return;
      case "settle":
        rmSync(files.grantFile(dir, effect.to), { force: true });
        this.granted = [];
        return;
      case "requeue": {
        const back = this.granted.splice(0).map((e) => (effect.suspect && !e.text.startsWith(MAY_REPEAT_NOTE) ? { ...e, text: MAY_REPEAT_NOTE + e.text } : e));
        held.unshift(...back);
        rmSync(files.grantFile(dir, effect.to), { force: true });
        return;
      }
      case "announce":
        return this.announce();
    }
  }
}
