/** Something the user said to one window: a mailbox entry. */
export interface Entry {
  text: string;
  at: number;
}
/** What call.json says: the window holding the call, once the hook names one, and when the call started. */
export interface CallMark {
  session: string | null;
  startedAt: number | null;
}
export function parseEntry(raw: unknown): Entry | null;
export function parseCall(raw: unknown): CallMark | null;
