/** Chạy Transformers.js trong Web Worker để giao diện không bị đơ. Mỗi yêu cầu là MỘT câu. */
import { pipeline } from "@huggingface/transformers";
import type { Hop } from "./models";

export type WorkerRequest = { hop: Hop; text: string };
export type WorkerReply =
  | { type: "download"; loaded: number; total: number }
  | { type: "result"; text: string }
  /** lỗi riêng cho một câu: luồng chính sẽ giữ nguyên câu gốc và đi tiếp */
  | { type: "error"; message: string }
  /** không nạp được mô hình: dừng cả bước dịch */
  | { type: "fatal"; message: string };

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

self.onmessage = async ({ data: { hop, text } }: MessageEvent<WorkerRequest>) => {
  let translator: any;
  try {
    translator = await load(hop.model);
  } catch (e) {
    post({ type: "fatal", message: (e as Error).message });
    return;
  }
  try {
    // Giới hạn đầu ra theo số token thật của câu: mô hình không còn sinh đến hết ngân sách khi bị lặp.
    let inTokens = Math.ceil(text.length / 3);
    try {
      inTokens = translator.tokenizer.encode(text).length;
    } catch {
      /* dùng ước lượng theo độ dài */
    }
    const out = await translator((hop.prefix ?? "") + text, {
      ...(hop.src ? { src_lang: hop.src, tgt_lang: hop.tgt } : {}),
      max_new_tokens: Math.min(512, Math.ceil(inTokens * 2.5) + 16),
      no_repeat_ngram_size: 4, // chống lặp cụm từ
    });
    post({ type: "result", text: (out as { translation_text: string }[])[0].translation_text });
  } catch (e) {
    post({ type: "error", message: (e as Error).message });
  }
};
