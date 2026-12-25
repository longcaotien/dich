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

/** Nhận diện ngôn ngữ của một tài liệu pdf.js đã mở, dựa trên khoảng 2000 ký tự đầu. */
export async function detectDocumentLanguage(doc: any, supported: string[]): Promise<string> {
  let sample = "";
  for (let p = 1; p <= doc.numPages && sample.length < 2000; p++) {
    const content = await (await doc.getPage(p)).getTextContent();
    sample += content.items.map((i: any) => i.str ?? "").join(" ") + " ";
  }
  return detectLanguage(sample, supported);
}

/* ---------- Khung chung: tách câu, gộp câu trùng, ghép lại ---------- */

/** Trả về null ở vị trí câu không dịch được. */
type Runner = (
  texts: string[],
  opts: TranslateOptions,
  progress: (done: number) => void
) => Promise<(string | null)[]>;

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
    let failed = 0;
    work.forEach((it, i) => {
      const done = parts[i].filter((s) => map.get(s) != null).length;
      if (done < parts[i].length) {
        failed += parts[i].length - done;
        // Không dịch được câu nào: để nguyên bản gốc. Dịch được một phần: dùng, nhưng không lưu đệm.
        if (!done) return;
        opts.onIncomplete?.(it.id);
      }
      const text = parts[i].map((s) => map.get(s) ?? s).join(glue);
      result.set(it.id, text.replace(/\s+/g, " ").trim().normalize("NFC"));
    });
    if (failed) opts.onWarning?.(`${failed} câu không dịch được – giữ nguyên bản gốc.`);
    if (work.length && !result.size) throw new Error("Bộ máy dịch không dịch được câu nào. Hãy chọn cách dịch khác.");
    return result;
  });
}

/* ---------- 1. Translator API có sẵn (Chrome 138+, Edge 148+) ---------- */

/** Dịch một câu bằng trình dịch có sẵn của trình duyệt. */
export type TextTranslator = (text: string, signal?: AbortSignal) => Promise<string>;

export type BuiltinResult =
  | { ok: true; translate: TextTranslator; destroy: () => void }
  | { ok: false; reason: "noApi" | "pair" | "error"; detail?: string };

/** Tên trình duyệt đang dùng, để thông báo lỗi cho đúng. */
export function browserName(): string {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return "Edge";
  if (/OPR\//.test(ua)) return "Opera";
  if (/Firefox\//.test(ua)) return "Firefox";
  if (/Chrome\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return "trình duyệt này";
}

/**
 * "Tự động" chỉ tin Chrome và Edge: một số bản Chromium khác có khai báo Translator
 * nhưng sập khi gọi.
 */
export function wantsBuiltin(engine: LocalEngine): boolean {
  if (engine === "browser") return true;
  if (engine !== "auto") return false;
  const brands: { brand: string }[] = (navigator as any).userAgentData?.brands ?? [];
  return brands.some((b) => b.brand === "Google Chrome" || b.brand === "Microsoft Edge");
}

/**
 * Tạo trình dịch có sẵn. Translator API không tồn tại trong Web Worker, nên hàm này
 * phải chạy trên luồng chính, ngay sau cú nhấp (để được phép tải gói ngôn ngữ).
 */
export function hasBuiltinApi(): boolean {
  const g = globalThis as any;
  return "Translator" in g || typeof g.translation?.createTranslator === "function";
}

export async function createBuiltin(
  src: string,
  tgt: string,
  signal: AbortSignal,
  status: Status
): Promise<BuiltinResult> {
  const g = globalThis as any;
  // API hiện tại (Translator) hoặc bản cũ (translation.createTranslator, Chrome/Edge trước 138).
  const modern = g.Translator;
  const legacy = g.translation;
  if (!modern && typeof legacy?.createTranslator !== "function") return { ok: false, reason: "noApi" };
  const pair = { sourceLanguage: src, targetLanguage: tgt };
  let translator: any;
  try {
    const availability = modern ? await modern.availability(pair) : await legacy.canTranslate(pair);
    if (availability === "unavailable" || availability === "no") return { ok: false, reason: "pair" };
    translator = modern
      ? await modern.create({
          ...pair,
          signal,
          monitor: (m: EventTarget) =>
            m.addEventListener("downloadprogress", (e: any) =>
              status(`Đang tải gói ngôn ngữ… ${Math.round(e.loaded * 100)}%`)
            ),
        })
      : await legacy.createTranslator(pair);
  } catch (e) {
    if (signal.aborted) throw aborted();
    const err = e as Error;
    // Trình duyệt chỉ cho tải gói ngôn ngữ sau một thao tác của người dùng.
    const detail =
      err.name === "NotAllowedError"
        ? "trình duyệt cần tải gói ngôn ngữ, hãy bấm Dịch lại để cho phép tải"
        : err.message || "không tạo được trình dịch";
    return { ok: false, reason: "error", detail };
  }
  return {
    ok: true,
    translate: (text, s) => translator.translate(text, { signal: s }),
    destroy: () => translator.destroy?.(),
  };
}

function withBuiltin(src: string, tgt: string, translate: TextTranslator): Prepared {
  return {
    name: "Trình dịch có sẵn của trình duyệt",
    translate: segmented("builtin@2", src, tgt, async (texts, opts, progress) => {
      const out: (string | null)[] = [];
      let failuresInRow = 0;
      for (const [i, text] of texts.entries()) {
        if (opts.signal?.aborted) throw aborted();
        try {
          out.push(await translate(text, opts.signal));
          failuresInRow = 0;
        } catch (e) {
          // Một câu lỗi thì bỏ qua; lỗi liên tiếp nghĩa là trình dịch đã hỏng.
          if (opts.signal?.aborted) throw aborted();
          if (++failuresInRow >= 5) throw e;
          out.push(null);
        }
        progress(i + 1);
      }
      return out;
    }),
  };
}

/** Thông báo lỗi khi chọn "Trình dịch Chrome/Edge" nhưng không dùng được. */
export function builtinErrorMessage(r: Extract<BuiltinResult, { ok: false }>, src: string, tgt: string): string {
  const name = browserName();
  if (r.reason === "noApi")
    return (
      `Trình duyệt ${name} không có trình dịch tích hợp (Translator API), nên không dùng được tuỳ chọn này. ` +
      `Hãy mở trang bằng Chrome 138+ hoặc Edge 148+ trên máy tính, hoặc chọn "Tự động", "M2M-100" hoặc "OPUS-MT" để dịch.`
    );
  if (r.reason === "pair")
    return (
      `Trình dịch của ${name} không hỗ trợ cặp ${src} → ${tgt}. ` +
      `Hãy chọn "M2M-100" hoặc "OPUS-MT" để dịch cặp ngôn ngữ này.`
    );
  return (
    `Không dùng được trình dịch của ${name} (${r.detail ?? "lỗi không rõ"}). ` +
    `Hãy chọn "M2M-100" hoặc "OPUS-MT", hoặc thử lại bằng Chrome 138+ / Edge 148+.`
  );
}

/* ---------- 2. Transformers.js (OPUS-MT / M2M-100) ---------- */

/** Không có phản hồi trong khoảng này → coi như câu đó bị treo. */
const SENTENCE_IDLE_MS = 120_000;

let worker: Worker | null = null;
const getWorker = () => (worker ??= new Worker(new URL("./worker.ts", import.meta.url), { type: "module" }));
const dropWorker = () => {
  worker?.terminate();
  worker = null;
};

/**
 * Dịch từng câu qua Worker. Câu nào lỗi hoặc treo quá lâu thì giữ nguyên bản gốc
 * và đi tiếp, nên một câu xấu không làm đứng cả tài liệu. Huỷ là dừng ngay.
 */
function runHop(
  hop: Hop,
  texts: (string | null)[],
  signal: AbortSignal | undefined,
  progress: (n: number) => void,
  status: Status
) {
  return new Promise<(string | null)[]>((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const out: (string | null)[] = [];
    let idx = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let w: Worker | null = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      signal?.removeEventListener("abort", onAbort);
      if (w) w.onmessage = w.onerror = null;
    };
    const fail = (e: Error) => {
      cleanup();
      dropWorker();
      reject(e);
    };
    function onAbort() {
      fail(aborted());
    }
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(onStall, SENTENCE_IDLE_MS);
    };
    const onStall = () => {
      status("Có một câu dịch quá lâu, giữ nguyên bản gốc và tiếp tục…");
      out.push(null);
      idx++;
      progress(idx);
      dropWorker(); // mô hình có thể đang kẹt: khởi động lại Worker cho câu sau
      send();
    };
    const send = () => {
      // Câu đã lỗi ở bước bắc cầu trước thì không dịch tiếp
      while (idx < texts.length && texts[idx] === null) {
        out.push(null);
        progress(++idx);
      }
      if (idx >= texts.length) {
        cleanup();
        return resolve(out);
      }
      w = getWorker();
      w.onerror = (e) => fail(new Error(e.message || "Không chạy được mô hình trên trình duyệt này."));
      w.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
        arm();
        if (data.type === "download") {
          status(`Đang tải mô hình… ${(data.loaded / 1e6).toFixed(0)}/${(data.total / 1e6).toFixed(0)} MB`);
          return;
        }
        if (data.type === "fatal") return fail(new Error(`Lỗi mô hình dịch: ${data.message}`));
        out.push(data.type === "result" ? data.text : null);
        idx++;
        progress(idx);
        send();
      };
      arm();
      w.postMessage({ hop, text: texts[idx]! } satisfies WorkerRequest);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    send();
  });
}

function onDevice(name: string, hops: Hop[], src: string, tgt: string, status: Status): Prepared {
  return {
    name,
    translate: segmented(`${name}@2`, src, tgt, async (texts, opts, progress) => {
      let current: (string | null)[] = texts;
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
 * Chuẩn bị bộ máy dịch. `builtin` là trình dịch của trình duyệt đã được tạo sẵn trên
 * luồng chính (nếu có); không có thì dùng mô hình chạy trên máy.
 */
export function prepareLocal(
  engine: LocalEngine,
  src: string,
  tgt: string,
  status: Status,
  builtin?: TextTranslator
): Prepared {
  if (src === tgt) throw new Error("Ngôn ngữ nguồn và đích đang giống nhau.");
  if (builtin) return withBuiltin(src, tgt, builtin);
  if (engine === "browser") throw new Error(builtinErrorMessage({ ok: false, reason: "noApi" }, src, tgt));
  if (engine === "opus") {
    const route = opusRoute(src, tgt);
    if (!route) throw new Error('OPUS-MT chưa hỗ trợ cặp ngôn ngữ này – hãy chọn "M2M-100" hoặc "Tự động".');
    return onDevice("OPUS-MT", route, src, tgt, status);
  }
  return onDevice("M2M-100", m2mRoute(src, tgt), src, tgt, status);
}
