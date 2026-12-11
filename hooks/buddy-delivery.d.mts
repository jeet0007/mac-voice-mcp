export interface DeliveryState {
  readonly call: "off" | "on";
  /** The call's startedAt, once a beat saw call.json name this window. */
  readonly epoch: number | null;
  /** Claude's main loop is in a turn: its tool calls and the hook deliver then. */
  readonly mainTurn: boolean;
  /** The words claimed and not yet settled, and the call they were claimed on. */
  readonly job: { readonly n: number; readonly epoch: number | null } | null;
  readonly n: number;
  /** Failed submits on this call. */
  readonly drops: number;
}

export type Outcome = "entered" | "empty" | "moved" | "dropped" | "threw" | "unknown";

export type DeliveryEvent =
  | { type: "call.start" }
  | { type: "call.end" }
  | { type: "turn.start" | "turn.complete"; agentId?: string }
  | { type: "seen"; call: { epoch: number; owner: "mine" | "other" | "unbound" } | null; waiting: boolean }
  | { type: "settled"; n: number; outcome: "entered" | "empty" | "moved" }
  | { type: "settled"; n: number; outcome: "dropped" | "threw" | "unknown"; reason: string };

export type DeliveryEffect =
  | { type: "watch" }
  | { type: "claim"; n: number }
  | { type: "finish"; n: number }
  | { type: "putBack"; n: number; mayRepeat: boolean }
  | { type: "toast"; text: string };

export const SUBMIT_TIMEOUT_MS: number;
export const MAX_DROPS: number;
export const initial: DeliveryState;
export function step(state: DeliveryState, event: DeliveryEvent): { state: DeliveryState; effects: DeliveryEffect[] };
