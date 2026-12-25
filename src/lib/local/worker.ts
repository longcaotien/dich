/** Chạy Transformers.js trong Web Worker để giao diện không bị đơ. */
import { pipeline } from "@huggingface/transformers";
import type { Hop } from "./models";

export type WorkerRequest = { hop: Hop; texts: string[] };
export type WorkerReply =
  | { type: "download"; loaded: number; total: number }
  | { type: "batch"; start: number; texts: string[] }
  | { type: "done" }
  | { type: "error"; message: string };

const post = (m: WorkerReply) => self.postMessage(m);
const loaded = new Map<string, Promise<any>>();

function load(model: string) {
  let p = loaded.get(model);
  if (!p) {
    const files = new Map<string, [number, number]>();
    p = pipeline("translation", model, {
      dtype: "q8",
      device: "wasm",
      progress_callback: (e: any) => {
        if (e.status !== "progress" || !e.total) return;
        files.set(e.file, [e.loaded, e.total]);
        const sum = [...files.values()].reduce((a, [l, t]) => [a[0] + l, a[1] + t], [0, 0]);
        post({ type: "download", loaded: sum[0], total: sum[1] });
      },
    });
    p.catch(() => loaded.delete(model));
    loaded.set(model, p);
  }
  return p;
}

const BATCH = 8;

self.onmessage = async ({ data: { hop, texts } }: MessageEvent<WorkerRequest>) => {
  try {
    const translator = await load(hop.model);
    for (let start = 0; start < texts.length; start += BATCH) {
      const batch = texts.slice(start, start + BATCH).map((t) => (hop.prefix ?? "") + t);
      const out = await translator(batch, {
        ...(hop.src ? { src_lang: hop.src, tgt_lang: hop.tgt } : {}),
        max_new_tokens: 512,
        no_repeat_ngram_size: 4, // chặn mô hình nhỏ lặp vô hạn
      });
      post({ type: "batch", start, texts: (out as { translation_text: string }[]).map((o) => o.translation_text) });
    }
    post({ type: "done" });
  } catch (e) {
    post({ type: "error", message: (e as Error).message });
  }
};
