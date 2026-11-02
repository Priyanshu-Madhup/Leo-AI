/// <reference lib="webworker" />
import { Tensor } from "@huggingface/transformers";
import { KokoroTTS, TextSplitterStream } from "kokoro-js";

// Kokoro runs off the main thread; each sentence comes back as PCM pieces as
// soon as they exist, so the first audio does not wait for the whole sentence.
const MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";

type Request =
  | { type: "load"; device?: "webgpu" | "wasm"; dtype?: "fp32" | "fp16" | "q8" | "q4" | "q4f16" }
  | { type: "synthesize"; job: number; text: string; voice?: string; speed?: number }
  | { type: "cancel"; upTo: number };

/**
 * Kokoro picks the voice style from a table by the length of each piece of
 * text, so very short pieces (a first clause, a narration line) sound like a
 * different voice from a full sentence. Every piece uses the style that a
 * sentence of this many tokens gets, so the voice stays the same throughout.
 */
const STYLE_TOKENS = 50;
const STYLE_DIM = 256;
const SAMPLE_RATE = 24000;
const voiceTables = new Map<string, Promise<Float32Array>>();

/** The voice file is fetched (and cached by the browser) the way kokoro-js does it. */
function voiceTable(voice: string): Promise<Float32Array> {
  let table = voiceTables.get(voice);
  if (!table) {
    const url = `https://huggingface.co/${MODEL}/resolve/main/voices/${voice}.bin`;
    table = (async () => {
      try {
        const cache = await caches.open("kokoro-voices");
        const hit = await cache.match(url);
        if (hit) return new Float32Array(await hit.arrayBuffer());
        const response = await fetch(url);
        await cache.put(url, response.clone());
        return new Float32Array(await response.arrayBuffer());
      } catch {
        return new Float32Array(await (await fetch(url)).arrayBuffer());
      }
    })();
    table.catch(() => voiceTables.delete(voice));
    voiceTables.set(voice, table);
  }
  return table;
}

/** Makes every piece of text use the same fixed voice style. */
function useSteadyStyle(model: KokoroTTS) {
  type Ids = { dims: number[] };
  (model as unknown as { generate_from_ids: unknown }).generate_from_ids = async (
    ids: Ids,
    { voice = "af_heart", speed = 1 }: { voice?: string; speed?: number } = {},
  ) => {
    const table = await voiceTable(voice);
    const offset = STYLE_TOKENS * STYLE_DIM;
    const style = new Tensor("float32", table.slice(offset, offset + STYLE_DIM), [1, STYLE_DIM]);
    const input = { input_ids: ids, style, speed: new Tensor("float32", [speed], [1]) };
    const { waveform } = await (model as unknown as { model(i: unknown): Promise<{ waveform: { data: Float32Array } }> }).model(input);
    return { audio: waveform.data, sampling_rate: SAMPLE_RATE };
  };
}

let tts: KokoroTTS | null = null;
let loading: Promise<void> | null = null;
let cancelledUpTo = 0;

function note(message: string) {
  report({ type: "log", message });
}

function report(message: unknown, transfer: Transferable[] = []) {
  (self as unknown as Worker).postMessage(message, transfer);
}

/**
 * kokoro-js only ends a stream when its splitter is closed, and a plain string
 * is never closed for you, so the last sentence would wait forever.
 */
function closedText(text: string): TextSplitterStream {
  const splitter = new TextSplitterStream();
  splitter.push(text);
  splitter.close();
  return splitter;
}

async function hasWebGpu(): Promise<boolean> {
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
    return !!gpu && !!(await gpu.requestAdapter());
  } catch {
    return false;
  }
}

async function load(forced?: "webgpu" | "wasm", dtype?: "fp32" | "fp16" | "q8" | "q4" | "q4f16"): Promise<void> {
  // Downloads arrive file by file; report one overall fraction.
  const files = new Map<string, { loaded: number; total: number }>();
  const progress_callback = (p: { status?: string; file?: string; loaded?: number; total?: number }) => {
    if (p.status !== "progress" || !p.file || !p.total) return;
    files.set(p.file, { loaded: p.loaded ?? 0, total: p.total });
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) (loaded += f.loaded, (total += f.total));
    report({ type: "progress", fraction: Math.min(1, loaded / total) });
  };
  note("[leo voice] speech: loading");
  try {
    if (forced === "webgpu" || (!forced && (await hasWebGpu()))) {
      tts = await KokoroTTS.from_pretrained(MODEL, { dtype: dtype ?? "fp32", device: "webgpu", progress_callback });
    }
  } catch (err) {
    console.warn("Leo voice: WebGPU speech failed, falling back to wasm", err);
    tts = null;
  }
  tts ??= await KokoroTTS.from_pretrained(MODEL, { dtype: dtype ?? "q8", device: "wasm", progress_callback });
  useSteadyStyle(tts);
  note(`[leo voice] speech: running on ${forced ?? "auto"}`);
  note("[leo voice] speech: model loaded, warming up");
  // Warm-up so the first spoken sentence is not the one that pays for compilation.
  for await (const _ of tts.stream(closedText("Ready."), { voice: "af_heart" })) void _;
  note("[leo voice] speech: ready");
}

self.onmessage = async (event: MessageEvent<Request>) => {
  const msg = event.data;
  if (msg.type === "cancel") {
    cancelledUpTo = Math.max(cancelledUpTo, msg.upTo);
    return;
  }
  if (msg.type === "load") {
    try {
      loading ??= load(msg.device, msg.dtype);
      await loading;
      report({ type: "ready" });
    } catch (err) {
      loading = null;
      report({ type: "error", message: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  const { job } = msg;
  try {
    if (!tts) throw new Error("Speech is not loaded yet.");
    for await (const piece of tts.stream(closedText(msg.text), { voice: (msg.voice ?? "af_heart") as never, speed: msg.speed ?? 1 })) {
      if (job <= cancelledUpTo) return; // dropped: say nothing more
      const samples = new Float32Array(piece.audio.audio);
      report({ type: "chunk", job, samples, sampleRate: piece.audio.sampling_rate }, [samples.buffer]);
    }
    report({ type: "done", job });
  } catch (err) {
    report({ type: "failed", job, message: err instanceof Error ? err.message : String(err) });
  }
};
