// The Kokoro voice in its own process, speaking a line-JSON protocol. See docs/specs/speech-output.md.
import { createWriteStream } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { errorMessage } from "../hooks/voice-shapes.mjs";
import { parseRequest, serialize, type Reply } from "./kokoro-protocol.js";
import { floatToPcm16 } from "./pcm.js";

const KOKORO_MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";

interface RawAudio {
  audio: Float32Array;
  sampling_rate: number;
}
interface KokoroTTSInstance {
  voices: Readonly<Record<string, object>>;
  generate(text: string, opts: { voice: string; speed?: number }): Promise<RawAudio>;
}
interface PretrainedOptions {
  dtype: "q8" | "fp32";
  device: "cpu";
  progress_callback: (p: { status?: string; file?: string; progress?: number }) => void;
}
interface KokoroModule {
  KokoroTTS: {
    from_pretrained(id: string, opts: PretrainedOptions): Promise<KokoroTTSInstance>;
  };
  env: { cacheDir: string; allowRemoteModels: boolean; allowLocalModels?: boolean };
}

const out = createWriteStream("", { fd: 3 });
out.on("error", () => process.exit(0)); // the server went away
const send = (msg: Reply) => out.write(serialize(msg));

async function main(): Promise<void> {
  const dir = process.env.KOKORO_DIR;
  if (!dir) throw new Error("KOKORO_DIR is not set");
  const dtype = process.env.KOKORO_DTYPE === "q8" ? "q8" : "fp32";
  const speed = Number(process.env.KOKORO_SPEED) > 0 ? Number(process.env.KOKORO_SPEED) : 1;

  const t0 = Date.now();
  const mod = (await import(pathToFileURL(path.join(dir, "entry.mjs")).href)) as KokoroModule;
  mod.env.cacheDir = path.join(dir, "models");
  mod.env.allowRemoteModels = process.env.KOKORO_ALLOW_DOWNLOAD === "1";
  let lastProgress = -1;
  const tts = await mod.KokoroTTS.from_pretrained(KOKORO_MODEL_ID, {
    dtype,
    device: "cpu",
    progress_callback: (p: { status?: string; file?: string; progress?: number }) => {
      if (p.status !== "progress" || !p.file?.endsWith(".onnx")) return;
      const pct = Math.floor((p.progress ?? 0) / 10) * 10;
      if (pct !== lastProgress) {
        lastProgress = pct;
        send({ type: "progress", message: `downloading the Kokoro model: ${pct}%` });
      }
    },
  });

  const voices = Object.keys(tts.voices);
  const wanted = process.env.KOKORO_VOICE || "af_heart";
  const voice = voices.includes(wanted) ? wanted : "af_heart";
  if (voice !== wanted) console.error(`[kokoro] unknown voice "${wanted}", using af_heart`);
  send({ type: "ready", voice, voices, loadMs: Date.now() - t0 });

  const cancelled = new Set<string>();
  let queue = Promise.resolve();
  const speakRequest = async (id: string, chunks: string[]) => {
    for (let seq = 0; seq < chunks.length; seq++) {
      // Generating blocks the event loop, so yield to read a cancel between chunks.
      await new Promise((r) => setImmediate(r));
      if (cancelled.has(id)) break;
      const audio = await tts.generate(chunks[seq]!, { voice, speed });
      if (cancelled.has(id)) break;
      send({ type: "audio", id, seq, pcm: floatToPcm16(audio.audio).toString("base64") });
    }
    send({ type: "done", id, cancelled: cancelled.delete(id), rssMb: Math.round(process.memoryUsage().rss / 1e6) });
  };

  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    const msg = parseRequest(line);
    if (!msg) return;
    const { id } = msg;
    if (msg.type === "cancel") cancelled.add(id);
    else {
      const { chunks } = msg;
      queue = queue
        .then(() => speakRequest(id, chunks))
        .catch((e: unknown) => {
          cancelled.delete(id);
          send({ type: "error", id, message: errorMessage(e) });
        });
    }
  });
  lines.on("close", () => void queue.finally(() => process.exit(0)));
}

main().catch((e: unknown) => {
  send({ type: "error", message: errorMessage(e), fatal: true });
  out.end(() => process.exit(1));
});
