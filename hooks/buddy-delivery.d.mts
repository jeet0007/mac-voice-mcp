/** Whose call call.json names: this window's, another's, one no window is named for yet, or none. */
export type CallOwner = "mine" | "other" | "unbound" | "none";

export interface DeliveryState {
  /** off; unbound: on, call.json not yet seen naming this window; mine; broken: a submit failed on this call. */
  readonly call: "off" | "unbound" | "mine" | "broken";
  /** Claude's main loop is in a turn: its tool calls and the hook deliver the inbox then. */
  readonly mainTurn: boolean;
  /** One check-and-submit at a time. */
  readonly delivering: boolean;
}

export type DeliveryEvent =
  | { type: "call.start" }
  | { type: "call.end" }
  | { type: "turn.start" }
  | { type: "turn.complete" }
  | { type: "poll" }
  | { type: "call.seen"; owner: CallOwner }
  | { type: "submit.settled"; outcome: "ok" | "skipped" }
  | { type: "submit.settled"; outcome: "dropped" | "threw"; reason: string };

export type DeliveryEffect =
  | { type: "watch" }
  | { type: "check" }
  | { type: "submit" }
  | { type: "restore" }
  | { type: "toast"; text: string };

export const initial: DeliveryState;
export function step(state: DeliveryState, event: DeliveryEvent): { state: DeliveryState; effects: DeliveryEffect[] };
