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

self.onmessage = async ({ data: { hop, texts } }: MessageEvent<WorkerRequest>) => {
  try {
    const translator = await load(hop.model);
    // Dịch từng câu: với bản q8, ghép nhiều câu dài ngắn khác nhau vào một lô làm chèn thêm chữ rác.
    for (const [start, text] of texts.entries()) {
      const out = await translator((hop.prefix ?? "") + text, {
        ...(hop.src ? { src_lang: hop.src, tgt_lang: hop.tgt } : {}),
        max_new_tokens: Math.min(512, 32 + text.length), // chặn mô hình lặp vô hạn
      });
      post({ type: "batch", start, texts: [(out as { translation_text: string }[])[0].translation_text] });
    }
    post({ type: "done" });
  } catch (e) {
    post({ type: "error", message: (e as Error).message });
  }
};
