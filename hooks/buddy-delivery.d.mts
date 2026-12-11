/** What Voice Buddy writes to its window's buddy.json for the server (src/mail/types.ts reads it). */
export interface Report {
  epoch: number;
  seq: number;
  turn: "idle" | "busy";
  /** The grant it is submitting now. */
  taking: number | null;
  /** The last grant it finished, and how. */
  done: number;
  outcome: Outcome | null;
}
export type Outcome = "entered" | "busy" | "dropped" | "threw" | "withdrawn" | "unknown";

/** What the server wrote to grant.json: words for this window's Claude. */
export interface Grant {
  epoch: number;
  n: number;
  text: string;
}

export interface DeliveryState {
  readonly call: "off" | "on";
  /** The call's startedAt, once a poll saw call.json name this window. */
  readonly epoch: number | null;
  /** Claude's main loop is in a turn: its tool calls and the hook deliver then. */
  readonly mainTurn: boolean;
  readonly job: { readonly n: number; readonly text: string; readonly epoch: number } | null;
  readonly done: number;
  readonly outcome: Outcome | null;
  readonly seq: number;
}

export type DeliveryEvent =
  | { type: "call.start" }
  | { type: "call.end" }
  | { type: "turn.start" | "turn.complete"; agentId?: string }
  | { type: "seen"; at: number; call: { epoch: number; owner: "mine" | "other" | "unbound" } | null; grant: Grant | null; last: Report | null }
  | { type: "confirmed"; ok: boolean }
  | { type: "settled"; n: number; outcome: "entered" }
  | { type: "settled"; n: number; outcome: "dropped" | "threw" | "unknown"; reason: string };

export type DeliveryEffect =
  | { type: "watch" }
  | { type: "report"; report: Report }
  | { type: "confirm"; n: number }
  | { type: "submit"; n: number; text: string }
  | { type: "toast"; text: string };

export const SUBMIT_TIMEOUT_MS: number;
export const initial: DeliveryState;
export function step(state: DeliveryState, event: DeliveryEvent): { state: DeliveryState; effects: DeliveryEffect[] };

type Fields = Readonly<Record<string, readonly string[]>>;
export const EVENT_STRINGS: { readonly [T in DeliveryEvent["type"]]: Fields };
export const EFFECT_STRINGS: { readonly [T in DeliveryEffect["type"]]: Fields };
export const TRACE_FIELDS: readonly string[];
export const TRACE_RING: number;
type Traced = Readonly<Record<string, string | number | boolean | null>>;
/** One step as the flight recorder may see it: enums and numbers only. */
export interface TracedStep {
  readonly event: Traced;
  readonly effects: readonly Traced[];
}
export function trace(event: DeliveryEvent, effects: readonly DeliveryEffect[]): TracedStep;
