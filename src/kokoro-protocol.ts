// The line-JSON messages between the server and the Kokoro worker, defined once. See docs/specs/speech-output.md.
import { isJsonObject, type Json, type JsonObject } from "./json.js";

export type Request = { type: "speak"; id: string; chunks: string[] } | { type: "cancel"; id: string };

export type Reply =
  | { type: "progress"; message: string }
  | { type: "ready"; voice: string; voices: string[]; loadMs: number }
  | { type: "audio"; id: string; seq: number; pcm: string }
  | { type: "done"; id: string; cancelled: boolean; rssMb: number }
  | { type: "error"; id?: string; message: string; fatal?: true };

export const serialize = (message: Request | Reply): string => JSON.stringify(message) + "\n";

function object(line: string): JsonObject | null {
  try {
    const value: Json = JSON.parse(line);
    return isJsonObject(value) ? value : null;
  } catch {
    return null;
  }
}

const str = (v: Json | undefined): v is string => typeof v === "string";
const num = (v: Json | undefined): v is number => typeof v === "number";
const strings = (v: Json | undefined): v is string[] => Array.isArray(v) && v.every(str);

export function parseRequest(line: string): Request | null {
  const m = object(line);
  if (!m || !str(m.id)) return null;
  if (m.type === "cancel") return { type: "cancel", id: m.id };
  return m.type === "speak" && strings(m.chunks) ? { type: "speak", id: m.id, chunks: m.chunks } : null;
}

export function parseReply(line: string): Reply | null {
  const m = object(line);
  switch (m?.type) {
    case "progress":
      return str(m.message) ? { type: "progress", message: m.message } : null;
    case "ready":
      return str(m.voice) && strings(m.voices) && num(m.loadMs) ? { type: "ready", voice: m.voice, voices: m.voices, loadMs: m.loadMs } : null;
    case "audio":
      return str(m.id) && num(m.seq) && str(m.pcm) ? { type: "audio", id: m.id, seq: m.seq, pcm: m.pcm } : null;
    case "done":
      return str(m.id) && num(m.rssMb) ? { type: "done", id: m.id, cancelled: m.cancelled === true, rssMb: m.rssMb } : null;
    case "error":
      if (!str(m.message)) return null;
      return { type: "error", message: m.message, ...(str(m.id) && { id: m.id }), ...(m.fatal === true && { fatal: true as const }) };
    default:
      return null;
  }
}
