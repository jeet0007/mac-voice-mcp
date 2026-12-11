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
