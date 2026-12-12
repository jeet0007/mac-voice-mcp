/** Something the user said to one window: a mailbox entry. */
export interface Entry {
  text: string;
  at: number;
}
/** What call.json says: the server holding the call, the window holding it once the hook names one, when it started, and the server it is moving to. */
export interface CallMark {
  pid: number | null;
  session: string | null;
  startedAt: number | null;
  movingTo: number | null;
}
/** listening.state or stop: when it was written, and for which window, when it names one. */
export interface Mark {
  at: number;
  session: string | null;
}
export function parseEntry(raw: unknown): Entry | null;
export function parseCall(raw: unknown): CallMark | null;
export function parseMark(raw: unknown): Mark | null;
export function parsePhase(raw: unknown): string | null;
export function parseSpeakArgs(raw: unknown): { listen: boolean };
export function parseCallArgs(raw: unknown): { action: "start" | "end" | null };
export function errorMessage(e: unknown): string;
export function toError(e: unknown): Error;
