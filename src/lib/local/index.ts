/** Dịch không cần API: trình dịch có sẵn của trình duyệt, hoặc mô hình chạy trên máy. */
import { optimized, splitSentences } from "../optimize";
import type { Translator, TranslateOptions } from "../translate";
import { m2mRoute, opusRoute, type Hop } from "./models";
import type { WorkerReply, WorkerRequest } from "./worker";

export type LocalEngine = "auto" | "browser" | "opus" | "m2m";

export interface Prepared {
  translate: Translator;
  name: string;
}

type Status = (message: string) => void;

const aborted = () => new DOMException("Đã huỷ", "AbortError");

/* ---------- Nhận diện ngôn ngữ nguồn ---------- */

export async function detectLanguage(sample: string, supported: string[]): Promise<string> {
  const { detect } = await import("tinyld");
  const code = detect(sample.slice(0, 4000), { only: supported });
  if (!code) throw new Error('Không nhận diện được ngôn ngữ nguồn – hãy chọn ở ô "Từ".');
  return code;
}

/* ---------- Khung chung: tách câu, gộp câu trùng, ghép lại ---------- */

type Runner = (texts: string[], opts: TranslateOptions, progress: (done: number) => void) => Promise<string[]>;

function segmented(scope: string, src: string, tgt: string, run: Runner): Translator {
  return optimized(scope, async (items, opts) => {
    const result = new Map<number, string>();
    // Các bộ máy này không rút gọn được theo "max": để pipeline tự thu nhỏ chữ.
    const work = items.filter((it) => it.max === undefined);
    const parts = work.map((it) => splitSentences(it.text, src));
    // Câu trùng chỉ dịch một lần
    const unique = [...new Set(parts.flat())];
    if (!unique.length) return result;
    const out = await run(unique, opts, (done) =>
      opts.onProgress?.(Math.round((done / unique.length) * work.length), work.length)
    );
    const map = new Map(unique.map((s, i) => [s, out[i]]));
    const glue = tgt === "zh" || tgt === "ja" ? "" : " ";
    work.forEach((it, i) => {
      const text = parts[i].map((s) => map.get(s) ?? s).join(glue);
      result.set(it.id, text.replace(/\s+/g, " ").trim().normalize("NFC"));
    });
    return result;
  });
}

/* ---------- 1. Translator API có sẵn (Chrome 138+, Edge 148+) ---------- */

async function builtin(src: string, tgt: string, signal: AbortSignal, status: Status): Promise<Prepared | null> {
  const api = (globalThis as any).Translator;
  if (!api) return null;
  const pair = { sourceLanguage: src, targetLanguage: tgt };
  if ((await api.availability(pair)) === "unavailable") return null;
  const translator = await api.create({
    ...pair,
    signal,
    monitor: (m: EventTarget) =>
      m.addEventListener("downloadprogress", (e: any) => status(`Đang tải gói ngôn ngữ… ${Math.round(e.loaded * 100)}%`)),
  });
  return {
    name: "Trình dịch có sẵn của trình duyệt",
    translate: segmented("builtin", src, tgt, async (texts, opts, progress) => {
      const out: string[] = [];
      for (const [i, text] of texts.entries()) {
        if (opts.signal?.aborted) throw aborted();
        out.push(await translator.translate(text, { signal: opts.signal }));
        progress(i + 1);
      }
      return out;
    }),
  };
}

/* ---------- 2. Transformers.js (OPUS-MT / M2M-100) ---------- */

let worker: Worker | null = null;

function runHop(hop: Hop, texts: string[], signal: AbortSignal | undefined, progress: (n: number) => void, status: Status) {
  return new Promise<string[]>((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    worker ??= new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const w = worker;
    const out: string[] = [];
    const finish = (error?: Error) => {
      signal?.removeEventListener("abort", stop);
      w.onmessage = w.onerror = null;
      if (error) reject(error);
      else resolve(out);
    };
    // Huỷ ngay: tắt worker (mô hình đã tải vẫn nằm trong bộ nhớ đệm trình duyệt)
    const kill = () => {
      w.terminate();
      worker = null;
    };
    const stop = () => {
      kill();
      finish(aborted());
    };
    signal?.addEventListener("abort", stop, { once: true });
    w.onerror = (e) => {
      kill();
      finish(new Error(e.message || "Không chạy được mô hình trên trình duyệt này."));
    };
    w.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      if (data.type === "download")
        status(`Đang tải mô hình… ${(data.loaded / 1e6).toFixed(0)}/${(data.total / 1e6).toFixed(0)} MB`);
      else if (data.type === "batch") {
        out.splice(data.start, data.texts.length, ...data.texts);
        progress(out.length);
      } else if (data.type === "done") finish();
      else {
        kill();
        finish(new Error(`Lỗi mô hình dịch: ${data.message}`));
      }
    };
    w.postMessage({ hop, texts } satisfies WorkerRequest);
  });
}

function onDevice(name: string, hops: Hop[], src: string, tgt: string, status: Status): Prepared {
  return {
    name,
    translate: segmented(name, src, tgt, async (texts, opts, progress) => {
      let current = texts;
      for (const [i, hop] of hops.entries())
        current = await runHop(
          hop,
          current,
          opts.signal,
          (n) => progress((i * texts.length + n) / hops.length),
          status
        );
      return current;
    }),
  };
}

/**
 * Chuẩn bị bộ máy dịch. Phải gọi ngay sau cú nhấp của người dùng:
 * Translator API chỉ cho tải gói ngôn ngữ khi có thao tác người dùng.
 */
export async function prepareLocal(
  engine: LocalEngine,
  src: string,
  tgt: string,
  signal: AbortSignal,
  status: Status
): Promise<Prepared> {
  if (src === tgt) throw new Error("Ngôn ngữ nguồn và đích đang giống nhau.");
  // Một số bản Chromium khác có khai báo Translator nhưng sập khi gọi: "Tự động" chỉ tin Chrome và Edge.
  const brands: { brand: string }[] = (navigator as any).userAgentData?.brands ?? [];
  const trusted = brands.some((b) => b.brand === "Google Chrome" || b.brand === "Microsoft Edge");
  if ((engine === "auto" && trusted) || engine === "browser") {
    try {
      const ready = await builtin(src, tgt, signal, status);
      if (ready) return ready;
      if (engine === "browser")
        throw new Error("Trình duyệt này không có sẵn trình dịch cho cặp ngôn ngữ đã chọn (cần Chrome 138+ hoặc Edge 148+).");
    } catch (e) {
      if (engine === "browser" || signal.aborted) throw e;
    }
  }
  if (engine === "opus") {
    const route = opusRoute(src, tgt);
    if (!route) throw new Error('OPUS-MT chưa hỗ trợ cặp ngôn ngữ này – hãy chọn "M2M-100" hoặc "Tự động".');
    return onDevice("OPUS-MT", route, src, tgt, status);
  }
  return onDevice("M2M-100", m2mRoute(src, tgt), src, tgt, status);
}
