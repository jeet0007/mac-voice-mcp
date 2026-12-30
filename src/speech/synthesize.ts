// Text to speech independent of where it plays: Kokoro PCM, the built-in voice's command, and speech into a WAV. See docs/specs/speech-output.md.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { Sound } from "../audio/device.js";
import { CONFIG, IS_MAC, IS_WIN } from "../config.js";
import { wavHeader } from "../endpointer.js";
import { flightEvent } from "../flight.js";
import { prepareForKokoro } from "../kokoro-text.js";
import { isKokoroInstalled, KOKORO_RATE, kokoroEnabled, kokoroWorker } from "../kokoro.js";
import { resamplePcm16, wavSeconds } from "../pcm.js";
import { CancelledError, run, SetupError, sleep, tail, toError, which, type RunResult } from "../proc.js";

export interface Spoken {
  engine: "kokoro" | "built-in";
  firstAudioMs?: number;
  coldStart?: boolean;
  // Why Kokoro failed, when the built-in voice spoke instead.
  fallback?: string;
}

export function findTts(): string | null {
  if (IS_MAC) return which("say") ?? (existsSync("/usr/bin/say") ? "/usr/bin/say" : null);
  if (IS_WIN) return "powershell.exe";
  return which("espeak-ng") ?? which("espeak");
}

export interface SayVoice {
  name: string;
  locale: string;
  // 3 = Premium, 2 = Enhanced, 1 = standard.
  quality: number;
}

// Parses `say -v '?'` lines such as "Ava (Premium)       en_US    # Hello! My name is Ava."
export function parseSayVoices(output: string): SayVoice[] {
  const voices: SayVoice[] = [];
  for (const line of output.split("\n")) {
    const m = /^(.+?)\s+([a-z]{2,3}_[A-Za-z0-9]+)\s+#/.exec(line.trimEnd());
    if (!m) continue;
    const name = m[1]!.trim();
    const quality = /\(Premium\)/i.test(name) ? 3 : /\(Enhanced\)/i.test(name) ? 2 : 1;
    voices.push({ name, locale: m[2]!, quality });
  }
  return voices;
}

export function pickVoice(voices: SayVoice[], language: string, systemLocale: string): SayVoice | null {
  const lang = (language && language !== "auto" ? language : systemLocale).toLowerCase().split(/[-_]/)[0] ?? "en";
  const region = (systemLocale.split(/[-_]/)[1] ?? "").toUpperCase();
  const inRegion = (v: SayVoice) => (region && v.locale.toUpperCase().endsWith(`_${region}`) ? 1 : 0);
  const candidates = voices.filter((v) => v.quality >= 2 && v.locale.toLowerCase().startsWith(`${lang}_`));
  candidates.sort((a, b) => b.quality - a.quality || inRegion(b) - inRegion(a) || a.name.localeCompare(b.name));
  return candidates[0] ?? null;
}

export interface VoiceChoice {
  // undefined: the system voice
  voice?: string;
  label: string;
  canUpgrade: boolean;
}

export const VOICE_UPGRADE_HINT =
  "it speaks with the voice chosen in System Settings → Accessibility → Spoken Content → System Voice. For a much more " +
  "natural one, pick a Premium voice there (Manage Voices… to download one, e.g. English → Ava (Premium)), or set " +
  "VOICE_MCP_VOICE=best to use the most natural voice installed.";

let voiceChoice: Promise<VoiceChoice> | undefined;

export function resetVoiceChoice(): void {
  voiceChoice = undefined;
}

export function chooseVoice(): Promise<VoiceChoice> {
  voiceChoice ??= (async (): Promise<VoiceChoice> => {
    const wanted = CONFIG.voice?.toLowerCase();
    if (!wanted || wanted === "default") return { label: "the system voice (System Settings → Spoken Content)", canUpgrade: IS_MAC };
    if (wanted !== "best") return { voice: CONFIG.voice, label: `${CONFIG.voice} (set by VOICE_MCP_VOICE)`, canUpgrade: false };
    const bin = IS_MAC ? findTts() : null;
    if (!bin) return { label: "the system voice", canUpgrade: false };
    try {
      const r = await run(bin, ["-v", "?"], { timeoutMs: 10_000 });
      const locale = Intl.DateTimeFormat().resolvedOptions().locale;
      const best = pickVoice(parseSayVoices(r.stdout), CONFIG.language, locale);
      if (best) return { voice: best.name, label: `${best.name} — the most natural voice installed`, canUpgrade: false };
    } catch {
      // keep the system voice
    }
    return { label: "the system voice", canUpgrade: true };
  })();
  return voiceChoice;
}

export async function builtInCommand(): Promise<{ bin: string; args: string[]; standby: boolean }> {
  const bin = findTts();
  if (!bin) throw new SetupError("No text-to-speech engine found. Install espeak-ng (e.g. `sudo apt install espeak-ng`).");
  const standby = CONFIG.voiceStandby && !kokoroEnabled();
  if (IS_MAC) {
    const args: string[] = [];
    const { voice } = await chooseVoice();
    if (voice) args.push("-v", voice);
    if (CONFIG.rate) args.push("-r", CONFIG.rate);
    args.push("-f", "-"); // stdin: no argv length limit, no flag injection
    return { bin, args, standby };
  }
  if (IS_WIN) {
    const ps =
      "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
      "$s.Speak([Console]::In.ReadToEnd())";
    return { bin, args: ["-NoProfile", "-NonInteractive", "-Command", ps], standby };
  }
  return { bin, args: ["--stdin"], standby };
}

const LEAD_MS = 30;
const TAIL_MS = 50;
const QUIET = 0.01 * 32768; // -40 dBFS
const SENTENCE_PAUSE_MS = 350;
const CLAUSE_PAUSE_MS = 200;
const samples = (ms: number) => Math.round((KOKORO_RATE * ms) / 1000);

function withPause(pcm: Buffer, chunk: string, last: boolean): Buffer {
  const n = pcm.length / 2;
  const loud = (i: number) => Math.abs(pcm.readInt16LE(i * 2)) >= QUIET;
  let start = 0;
  while (start < n && !loud(start)) start++;
  let end = n;
  while (end > start && !loud(end - 1)) end--;
  const body = pcm.subarray(Math.max(0, start - samples(LEAD_MS)) * 2, Math.min(n, end + samples(TAIL_MS)) * 2);
  if (last) return body;
  const pause = /[.!?…]["'”’)\]]*$/.test(chunk) ? SENTENCE_PAUSE_MS : /[,;:—–-]["'”’)\]]*$/.test(chunk) ? CLAUSE_PAUSE_MS : 0;
  return Buffer.concat([body, Buffer.alloc(samples(pause) * 2)]);
}

export interface KokoroSpeech {
  /** null: nothing to say. Throws if Kokoro can't start. */
  load(): Promise<Sound | null>;
  unspoken(): string;
  readonly stats: { firstAudioMs: number; coldStart: boolean };
}

// On a call, silence before the first word reads as "you didn't hear me", so a short gap later is the lesser harm.
export const MAX_PREROLL_MS = 1500;

export interface Arrived {
  at: number;
  chars: number;
  audioMs: number;
}

// When to start playing so every later chunk is ready before playback reaches it, at the speed of the latest one.
export function prerollUntil(requestedAt: number, arrived: readonly Arrived[], toCome: readonly number[]): number {
  const last = arrived.at(-1)!;
  const before = arrived.at(-2)?.at ?? requestedAt;
  const genPerChar = (last.at - before) / Math.max(1, last.chars);
  const audioPerChar = arrived.reduce((n, a) => n + a.audioMs, 0) / Math.max(1, arrived.reduce((n, a) => n + a.chars, 0));
  let readyAt = last.at;
  let playedBefore = arrived.reduce((n, a) => n + a.audioMs, 0);
  let start = -Infinity;
  for (const chars of toCome) {
    readyAt += genPerChar * chars;
    start = Math.max(start, readyAt - playedBefore);
    playedBefore += audioPerChar * chars;
  }
  return Math.min(start, arrived[0]!.at + MAX_PREROLL_MS);
}

export function kokoroSpeech(text: string, signal: AbortSignal): KokoroSpeech {
  const chunks = prepareForKokoro(text);
  const t0 = Date.now();
  const stats = { firstAudioMs: 0, coldStart: false };
  let handed = 0;

  async function* pcm(): AsyncGenerator<Buffer> {
    const ready: Buffer[] = [];
    const arrived: Arrived[] = [];
    let playsUntil: number | null = null;
    const s: { end?: { error?: Error }; wake?: () => void } = {};
    const cancel = new AbortController();
    const onAbort = () => cancel.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    kokoroWorker
      .speak(
        chunks,
        (seq, audio) => {
          const now = Date.now();
          if (seq === 0) stats.firstAudioMs = now - t0;
          const sound = withPause(audio, chunks[seq]!, seq === chunks.length - 1);
          const audioMs = (sound.length / 2 / KOKORO_RATE) * 1000;
          arrived.push({ at: now, chars: chunks[seq]!.length, audioMs });
          if (playsUntil !== null) {
            if (now > playsUntil) flightEvent("speak.gap", { seq, ms: Math.round(now - playsUntil) });
            playsUntil = Math.max(playsUntil, now) + audioMs;
          }
          ready.push(sound);
          s.wake?.();
        },
        cancel.signal,
      )
      .then(
        (r) => (s.end = r.cancelled ? { error: new CancelledError() } : {}),
        (e: unknown) => (s.end = { error: toError(e) }),
      )
      .finally(() => s.wake?.());
    const woken = () => new Promise<void>((resolve) => (s.wake = resolve));
    try {
      for (;;) {
        if (playsUntil === null && ready.length && !s.end) {
          const hold = prerollUntil(t0, arrived, chunks.slice(arrived.length).map((c) => c.length)) - Date.now();
          if (hold > 0) {
            await Promise.race([woken(), sleep(hold)]);
            continue;
          }
        }
        const next = ready.shift();
        if (next) {
          if (playsUntil === null) {
            const buffered = arrived.reduce((n, a) => n + a.audioMs, 0);
            if (arrived.length > 1) flightEvent("speak.preroll", { chunks: arrived.length, ms: Math.round(Date.now() - arrived[0]!.at) });
            playsUntil = Date.now() + buffered;
          }
          handed++;
          yield next;
        } else if (s.end) {
          if (s.end.error) throw s.end.error;
          return;
        } else {
          await woken();
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!s.end) cancel.abort();
    }
  }

  return {
    stats,
    unspoken: () => chunks.slice(handed).join(" "),
    async load() {
      if (!chunks.length) return null;
      if (!isKokoroInstalled()) throw new SetupError("the Kokoro voice isn't installed — call voice_setup with kokoro=true");
      if (signal.aborted) throw new CancelledError();
      stats.coldStart = !kokoroWorker.running;
      await kokoroWorker.start();
      if (signal.aborted) throw new CancelledError();
      return { kind: "speech", chunks: pcm() };
    },
  };
}

export async function synthesizeToFile(text: string, outFile: string): Promise<Spoken> {
  if (kokoroEnabled()) return { engine: "kokoro", ...(await kokoroToFile(text, outFile)) };
  const bin = findTts();
  if (!bin) throw new SetupError("No text-to-speech engine found.");
  const { voice } = IS_MAC ? await chooseVoice() : { voice: undefined };
  const once = async (): Promise<number> => {
    let result: RunResult;
    if (IS_MAC) {
      const args = [...(voice ? ["-v", voice] : []), "-o", outFile, "--file-format=WAVE", "--data-format=LEI16@16000", "-f", "-"];
      result = await run(bin, args, { input: text, timeoutMs: 60_000 });
    } else if (/espeak/.test(bin)) {
      result = await run(bin, ["-w", outFile, "--stdin"], { input: text, timeoutMs: 60_000 });
    } else {
      throw new SetupError("Writing speech to a file needs macOS `say` or espeak-ng.");
    }
    if (result.code !== 0) throw new Error(`Text-to-speech to file failed (exit ${result.code}): ${tail(result.stderr) || "no output"}`);
    return wavSeconds(await readFile(outFile));
  };
  // `say` can exit fine yet write almost no audio when the voice's speech data is missing.
  const expected = text.trim().split(/\s+/).length > 2;
  let seconds = await once();
  if (expected && seconds < 0.3) seconds = await once();
  if (expected && seconds < 0.3) {
    throw new Error(
      `Text-to-speech wrote only ${seconds.toFixed(2)} s of audio for "${text.slice(0, 40)}…" with ${voice ? `the voice "${voice}"` : "the system voice"}. ` +
        "That voice may be missing its speech data: pick another with VOICE_MCP_VOICE (list them with `say -v '?'`).",
    );
  }
  return { engine: "built-in" };
}

async function kokoroToFile(text: string, outFile: string): Promise<{ firstAudioMs: number; coldStart: boolean }> {
  const chunks = prepareForKokoro(text);
  if (!isKokoroInstalled()) throw new SetupError("the Kokoro voice isn't installed — call voice_setup with kokoro=true");
  const t0 = Date.now();
  const coldStart = !kokoroWorker.running;
  await kokoroWorker.start();
  const parts: Buffer[] = [];
  let firstAudioMs = 0;
  await kokoroWorker.speak(chunks, (seq, pcm) => {
    if (seq === 0) firstAudioMs = Date.now() - t0;
    parts[seq] = withPause(pcm, chunks[seq]!, seq === chunks.length - 1);
  });
  const pcm16k = resamplePcm16(Buffer.concat(parts), KOKORO_RATE, 16_000);
  await writeFile(outFile, Buffer.concat([wavHeader(pcm16k.length), pcm16k]));
  return { firstAudioMs, coldStart };
}
