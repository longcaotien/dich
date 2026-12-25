import { optimized } from "./optimize";

/** Gọi API tương thích OpenAI, dịch theo lô với kiểm tra kết quả và thử lại. */

export interface ApiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface TranslateItem {
  id: number;
  text: string;
  /** giới hạn số ký tự khi cần bản dịch ngắn hơn */
  max?: number;
}

export interface TranslateOptions {
  sourceLang: string;
  targetLang: string;
  glossary?: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  onWarning?: (msg: string) => void;
  /** đoạn chỉ dịch được một phần: không lưu đệm để lần sau dịch lại */
  onIncomplete?: (id: number) => void;
}

export type Translator = (items: TranslateItem[], opts: TranslateOptions) => Promise<Map<number, string>>;

class FatalError extends Error {}

const trimBase = (u: string) => u.trim().replace(/\/+$/, "");

export async function listModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const res = await fetch(`${trimBase(baseUrl)}/models`, { headers: { Authorization: `Bearer ${apiKey.trim()}` } });
  if (res.status === 401 || res.status === 403) throw new Error("API key không hợp lệ.");
  if (!res.ok) throw new Error(`Máy chủ trả về lỗi ${res.status}.`);
  const json = await res.json();
  return ((json.data ?? []) as { id: string }[]).map((m) => m.id).sort();
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(t);
      reject(new DOMException("Đã huỷ", "AbortError"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });

async function chat(cfg: ApiConfig, system: string, user: string, signal?: AbortSignal): Promise<string> {
  let lastError = "";
  let wait = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (signal?.aborted) throw new DOMException("Đã huỷ", "AbortError");
    try {
      const timeout = AbortSignal.timeout(150_000);
      const res = await fetch(`${trimBase(cfg.baseUrl)}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey.trim()}` },
        body: JSON.stringify({
          model: cfg.model,
          stream: false,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!res.ok) {
        wait = Math.min(60, Number(res.headers.get("retry-after")) || 0) * 1000;
        const body = await res.json().catch(() => null);
        const detail = body?.error?.message ?? res.statusText;
        if ([400, 401, 402, 403, 404].includes(res.status))
          throw new FatalError(
            res.status === 401 ? "API key không hợp lệ (401)." : `API lỗi ${res.status} với model "${cfg.model}": ${detail}`
          );
        throw new Error(`API lỗi ${res.status}: ${detail}`);
      }
      const json = await res.json();
      const content = json.choices?.[0]?.message?.content;
      if (!content) throw new Error("API trả về nội dung rỗng.");
      return content;
    } catch (e) {
      if (e instanceof FatalError || signal?.aborted) throw e;
      lastError = (e as Error).message;
      if (attempt < 3) await sleep(wait || 1500 * 2 ** attempt, signal);
    }
  }
  throw new Error(lastError || "Không kết nối được API.");
}

function parseReply(reply: string): Map<number, string> {
  const out = new Map<number, string>();
  const clean = reply.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/```(?:json)?/g, "");
  const a = clean.indexOf("{");
  const b = clean.lastIndexOf("}");
  if (a < 0 || b <= a) return out;
  try {
    const json = JSON.parse(clean.slice(a, b + 1));
    for (const it of json.items ?? []) {
      if (typeof it?.t === "string" && it.t.trim() && Number.isFinite(Number(it.id)))
        out.set(Number(it.id), it.t.replace(/\s+/g, " ").trim().normalize("NFC"));
    }
  } catch {
    /* JSON hỏng: sẽ thử lại với lô nhỏ hơn */
  }
  return out;
}

export function createTranslator(cfg: ApiConfig): Translator {
  return optimized(`api:${cfg.baseUrl}:${cfg.model}`, async (items, opts) => {
    const system = [
      `You are a professional document translator. Translate from ${opts.sourceLang} into ${opts.targetLang}.`,
      "The texts are paragraphs, headings, table cells and labels extracted from one PDF, in reading order. Use neighbouring items as context and keep terminology consistent.",
      "Rules:",
      "- Translate each item independently: never merge, split, drop or reorder items.",
      "- Keep numbers, codes, URLs, e-mails, formulas, variable names and proper nouns unchanged.",
      "- Be concise: the translation must fit the space of the original text. Do not add explanations, markdown or line breaks.",
      '- If an item has "max", the translation must not exceed that many characters; abbreviate or rephrase if needed.',
      "- If an item is already in the target language, return it unchanged.",
      opts.glossary?.trim() ? `- Follow this glossary / instruction:\n${opts.glossary.trim()}` : "",
      'Reply with ONLY valid JSON: {"items":[{"id":0,"t":"translation"}]}',
    ]
      .filter(Boolean)
      .join("\n");

    const batches: TranslateItem[][] = [];
    let cur: TranslateItem[] = [];
    let chars = 0;
    for (const it of items) {
      if (cur.length && (cur.length >= 30 || chars + it.text.length > 3500)) {
        batches.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(it);
      chars += it.text.length;
    }
    if (cur.length) batches.push(cur);

    const result = new Map<number, string>();
    let done = 0;
    const total = items.length;

    const run = async (batch: TranslateItem[], depth: number): Promise<void> => {
      const payload = JSON.stringify({ items: batch.map((b) => ({ id: b.id, text: b.text, max: b.max })) });
      const got = parseReply(await chat(cfg, system, payload, opts.signal));
      for (const b of batch) {
        const t = got.get(b.id);
        if (t !== undefined) {
          result.set(b.id, t);
          done++;
        }
      }
      opts.onProgress?.(done, total);
      const missing = batch.filter((b) => !got.has(b.id));
      if (!missing.length) return;
      if (depth >= 3) {
        opts.onWarning?.(`${missing.length} đoạn không nhận được bản dịch – giữ nguyên bản gốc.`);
        return;
      }
      const half = Math.ceil(missing.length / 2);
      await run(missing.slice(0, half), depth + 1);
      if (missing.length > half) await run(missing.slice(half), depth + 1);
    };

    let next = 0;
    let failures = 0;
    const worker = async () => {
      while (next < batches.length) {
        const batch = batches[next++];
        try {
          await run(batch, 0);
        } catch (e) {
          if (e instanceof FatalError || (e as Error).name === "AbortError" || ++failures >= 3 || batches.length === 1)
            throw e;
          opts.onWarning?.(`Một lô dịch thất bại (${(e as Error).message}) – giữ nguyên bản gốc.`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, batches.length) }, worker));
    if (total && !result.size) throw new Error("API không trả về bản dịch hợp lệ. Hãy thử model khác.");

    return result;
  });
}
