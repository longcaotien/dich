/** Lớp tối ưu dùng chung cho mọi bộ máy dịch: bỏ qua, gộp trùng, nhớ đệm, tách câu. */
import { cacheLoad, cacheStoreMany, cacheTrim } from "./store";
import type { TranslateItem, Translator } from "./translate";

const cache = new Map<string, string>();
const CACHE_LIMIT = 20_000;

/* Bộ nhớ đệm được lưu xuống IndexedDB: tắt trang/mở lại, đoạn đã dịch
   trước đó không bị dịch lại khi chạy tiếp. */
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const dirty = new Set<string>();

function hydrate(): Promise<void> {
  if (hydrated) return Promise.resolve();
  hydratePromise ??= (async () => {
    try {
      for (const [k, v] of await cacheLoad(CACHE_LIMIT)) cache.set(k, v);
    } catch {
      /* không đọc được bộ nhớ đệm: dịch lại như bình thường */
    }
    hydrated = true;
  })();
  return hydratePromise;
}

function schedulePersist(key: string) {
  dirty.add(key);
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const entries: [string, string][] = [];
    for (const k of dirty) {
      const v = cache.get(k);
      if (v !== undefined) entries.push([k, v]);
    }
    dirty.clear();
    void cacheStoreMany(entries).then(() => {
      if (cache.size > CACHE_LIMIT) return cacheTrim(CACHE_LIMIT);
    });
  }, 800);
}

/** Chuỗi không có chữ cái, hoặc chỉ là URL/e-mail → không cần dịch. */
export function needsTranslation(text: string): boolean {
  const t = text.trim();
  return /\p{L}/u.test(t) && !/^(https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w-]+\.[\w.]+)$/i.test(t);
}

/**
 * Bọc một bộ máy dịch: chỉ gửi đi những đoạn thật sự cần và chưa từng dịch.
 * Đoạn không có trong kết quả được pipeline giữ nguyên bản gốc.
 */
export function optimized(scope: string, core: Translator): Translator {
  return async (items, opts) => {
    await hydrate();
    const prefix = JSON.stringify([scope, opts.sourceLang, opts.targetLang, opts.glossary ?? ""]);
    const keyOf = (it: TranslateItem) => `${prefix}|${it.max ?? ""}|${it.text}`;
    const result = new Map<number, string>();
    const pending = new Map<string, TranslateItem[]>();

    for (const it of items) {
      if (!needsTranslation(it.text)) continue;
      const key = keyOf(it);
      const hit = cache.get(key);
      if (hit !== undefined) result.set(it.id, hit);
      else pending.get(key)?.push(it) ?? pending.set(key, [it]);
    }
    if (!pending.size) return result;

    const incomplete = new Set<number>();
    const got = await core(
      [...pending.values()].map((group) => group[0]),
      { ...opts, onIncomplete: (id) => incomplete.add(id) }
    );
    for (const [key, group] of pending) {
      const t = got.get(group[0].id);
      if (t === undefined) continue;
      if (!incomplete.has(group[0].id)) {
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
        cache.set(key, t);
        schedulePersist(key);
      }
      for (const it of group) result.set(it.id, t);
    }
    return result;
  };
}

const MAX_SEGMENT = 400;

/** Tách đoạn dài thành câu (mô hình nhỏ dịch từng câu chính xác hơn và không bị cắt cụt). */
export function splitSentences(text: string, lang: string): string[] {
  const sentences = Array.from(new Intl.Segmenter(lang, { granularity: "sentence" }).segment(text), (s) => s.segment.trim());
  const out: string[] = [];
  for (let s of sentences) {
    while (s.length > MAX_SEGMENT) {
      const head = s.slice(0, MAX_SEGMENT);
      let cut = Math.max(head.lastIndexOf("; "), head.lastIndexOf(", "), head.lastIndexOf("，"), head.lastIndexOf("、")) + 1;
      if (cut < MAX_SEGMENT / 2) cut = head.lastIndexOf(" ");
      if (cut <= 0) cut = MAX_SEGMENT;
      out.push(s.slice(0, cut).trim());
      s = s.slice(cut).trim();
    }
    if (s) out.push(s);
  }
  return out;
}
