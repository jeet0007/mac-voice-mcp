// The call's mail as data: the pure broker's state, events and effects. See docs/specs/mailboxes.md.

// Privacy: the shell holds the words; no field here carries them.
export type Turn = "idle" | "busy";
export type Outcome = "entered" | "busy" | "dropped" | "threw" | "withdrawn" | "unknown";
export type Courier = "unknown" | Turn | "broken";

/** What Voice Buddy last wrote to its window's buddy.json. */
export interface Report {
  readonly epoch: number;
  readonly seq: number;
  readonly turn: Turn;
  readonly taking: number | null;
  readonly done: number;
  readonly outcome: Outcome | null;
}

export interface Grant {
  readonly n: number;
  readonly to: string;
  readonly at: number;
  /** When Voice Buddy first reported taking it. */
  readonly taken: number | null;
  readonly withdrawn: { readonly at: number; readonly seq: number } | null;
}

export interface MailState {
  readonly epoch: number;
  readonly holder: string | null;
  readonly waiting: boolean;
  readonly courier: Courier;
  readonly seq: number;
  readonly drops: number;
  readonly n: number;
  readonly grant: Grant | null;
}

export type MailEvent = { readonly at: number } & (
  | { readonly type: "posted" }
  | { readonly type: "polled"; readonly holder: string | null; readonly waiting: boolean; readonly report: Report | null }
  | { readonly type: "granted"; readonly n: number; readonly count: number }
);

export type MailEffect =
  | { readonly type: "address"; readonly to: string }
  | { readonly type: "grant"; readonly n: number; readonly to: string }
  | { readonly type: "withdraw"; readonly n: number; readonly to: string }
  | { readonly type: "settle"; readonly n: number; readonly to: string }
  | { readonly type: "requeue"; readonly n: number; readonly to: string; readonly suspect: boolean }
  | { readonly type: "announce" };

/** Who took a batch of words in this server. The hook and a grant are the other takers. */
export const TAKERS = ["say", "listen", "speak_and_listen"] as const;
export type Taker = (typeof TAKERS)[number];

// Claude Code's session ids are UUIDs: a pattern no transcript can match.
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Keyed records, so leaving a value out of the allowlist fails to compile.
const TURNS = Object.keys({ idle: 1, busy: 1 } satisfies Record<Turn, 1>) as Turn[];
const OUTCOMES = Object.keys({ entered: 1, busy: 1, dropped: 1, threw: 1, withdrawn: 1, unknown: 1 } satisfies Record<Outcome, 1>) as Outcome[];

// A free string field needs a pattern, an enum field its values, a nested object its own table.
type Strings<V> = {
  readonly [K in keyof V as K extends "type" ? never : NonNullable<V[K]> extends string | object ? K : never]-?: NonNullable<V[K]> extends string
    ? string extends NonNullable<V[K]>
      ? RegExp
      : readonly NonNullable<V[K]>[]
    : Strings<NonNullable<V[K]>>;
};
type StringTable<U extends { type: string }> = { readonly [T in U["type"]]: Strings<Extract<U, { type: T }>> };

// The flight recorder's allowlist is built from these tables.
export const MAIL_EVENT_STRINGS = {
  posted: {},
  polled: { holder: SESSION_ID, report: { turn: TURNS, outcome: OUTCOMES } },
  granted: {},
} as const satisfies StringTable<MailEvent>;

export const MAIL_EFFECT_STRINGS = {
  address: { to: SESSION_ID },
  grant: { to: SESSION_ID },
  withdraw: { to: SESSION_ID },
  settle: { to: SESSION_ID },
  requeue: { to: SESSION_ID },
  announce: {},
} as const satisfies StringTable<MailEffect>;
