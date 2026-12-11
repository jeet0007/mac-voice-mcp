// Routes a call's words to the window holding it, and grants them to its Voice Buddy while Claude is idle. See docs/specs/mailboxes.md.
import type { Courier, MailEffect, MailEvent, MailState, Report } from "./types.js";

export const GRANT_TIMEOUT_MS = 5000;

type Step = readonly [MailState, readonly MailEffect[]];

export const initial = (epoch: number): MailState => ({ epoch, holder: null, waiting: false, courier: "unknown", seq: 0, drops: 0, n: 0, grant: null });

export function step(s: MailState, e: MailEvent): Step {
  switch (e.type) {
    case "posted":
      return offer({ ...s, waiting: true }, s.holder ? [{ type: "address", to: s.holder }] : [], e.at);
    case "granted":
      return s.grant?.n === e.n && e.count === 0 ? [{ ...s, grant: null, waiting: false }, []] : [s, []];
    case "polled":
      return polled(s, e);
  }
}

const unlessBroken = (s: MailState, c: Courier): Courier => (s.courier === "broken" ? "broken" : c);

function polled(s: MailState, e: MailEvent & { type: "polled" }): Step {
  const fx: MailEffect[] = [];
  let requeued = false;
  const requeue = (suspect: boolean) => {
    fx.push({ type: "requeue", n: s.grant!.n, to: s.grant!.to, suspect });
    if (s.holder) fx.push({ type: "address", to: s.holder });
    requeued = true;
    s = { ...s, grant: null };
  };

  if (e.holder !== s.holder) {
    const g = s.grant;
    s = { ...s, holder: e.holder, courier: unlessBroken(s, "unknown"), seq: 0 };
    if (g?.taken) fx.push({ type: "settle", n: g.n, to: g.to });
    else if (g) {
      fx.push({ type: "requeue", n: g.n, to: g.to, suspect: true });
      requeued = true;
    }
    s = { ...s, grant: null };
    if (e.holder) fx.push({ type: "address", to: e.holder });
  }

  const r = e.report;
  if (r && r.epoch === s.epoch && r.seq > s.seq) {
    s = { ...s, seq: r.seq, courier: unlessBroken(s, r.turn) };
    const g = s.grant;
    if (g && r.done === g.n) settled(r);
    else if (g && r.taking === g.n) s = { ...s, grant: { ...g, taken: true } };
    else if (g?.withdrawn) requeue(false);
  }

  const g = s.grant;
  if (g && !g.taken && !g.withdrawn && e.at - g.at >= GRANT_TIMEOUT_MS) {
    fx.push({ type: "withdraw", n: g.n, to: g.to });
    s = { ...s, courier: unlessBroken(s, "unknown"), grant: { ...g, withdrawn: { at: e.at, seq: s.seq } } };
  } else if (g && !g.taken && g.withdrawn && e.at - g.withdrawn.at >= GRANT_TIMEOUT_MS) requeue(true);

  return offer({ ...s, waiting: e.waiting || requeued }, fx, e.at);

  function settled(r: Report): void {
    if (r.outcome === "entered") {
      fx.push({ type: "settle", n: s.grant!.n, to: s.grant!.to });
      s = { ...s, grant: null };
      return;
    }
    const failed = r.outcome === "dropped" || r.outcome === "threw";
    requeue(false);
    if (!failed) return;
    s = { ...s, drops: s.drops + 1 };
    if (s.drops < 2) return;
    s = { ...s, courier: "broken" };
    fx.push({ type: "announce" });
  }
}

function offer(s: MailState, fx: readonly MailEffect[], at: number): Step {
  if (s.grant || !s.waiting || !s.holder || s.courier !== "idle") return [s, fx];
  const n = s.n + 1;
  return [
    { ...s, n, grant: { n, to: s.holder, at, taken: false, withdrawn: null } },
    [...fx, { type: "grant", n, to: s.holder }],
  ];
}
