/**
 * Lưu phiên dịch vào IndexedDB trên máy người dùng:
 * tắt trang / mở lại vẫn còn tệp gốc, tiến trình và kết quả.
 * Mật khẩu PDF và API key KHÔNG lưu ở đây (chỉ giữ trong bộ nhớ phiên).
 */
import type { Report } from "./pipeline";

export interface JobSettings {
  engine: string;
  source: string;
  target: string;
  pages: string;
  glossary: string;
  baseUrl: string;
  model: string;
}

export type JobStatus = "idle" | "running" | "done" | "error" | "cancelled";

export interface JobSnapshot {
  id: "current";
  version: 1;
  status: JobStatus;
  file: { name: string; size: number; bytes: Uint8Array } | null;
  settings: JobSettings;
  progress: { percent: number; message: string } | null;
  result: { bytes: Uint8Array; report: Report; name: string } | null;
  error: string;
  startedAt: number | null;
  updatedAt: number;
  finishedAt: number | null;
}

export const emptyJob = (): JobSnapshot => ({
  id: "current",
  version: 1,
  status: "idle",
  file: null,
  settings: { engine: "auto", source: "auto", target: "vi", pages: "", glossary: "", baseUrl: "", model: "" },
  progress: null,
  result: null,
  error: "",
  startedAt: null,
  updatedAt: Date.now(),
  finishedAt: null,
});

const DB_NAME = "pdf-lingua";
const DB_VERSION = 2;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("jobs")) db.createObjectStore("jobs", { keyPath: "id" });
      if (!db.objectStoreNames.contains("cache")) db.createObjectStore("cache", { keyPath: "k" });
      if (!db.objectStoreNames.contains("files")) db.createObjectStore("files", { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      console.warn("Không mở được IndexedDB:", req.error);
      resolve(null);
    };
  });
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) return resolve(null);
        let req: IDBRequest<T>;
        try {
          req = run(db.transaction(store, mode).objectStore(store));
        } catch {
          return resolve(null);
        }
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          console.warn("IndexedDB lỗi:", req.error);
          resolve(null);
        };
      })
  );
}

interface FileRecord {
  id: string;
  name: string;
  size: number;
  bytes: Uint8Array;
  report?: Report;
}

/** Đọc bản lưu phiên dịch hiện tại (null nếu chưa có / không dùng được). */
export async function loadJob(): Promise<JobSnapshot | null> {
  const [meta, file, result] = await Promise.all([
    tx<JobSnapshot>("jobs", "readonly", (s) => s.get("current")),
    tx<FileRecord>("files", "readonly", (s) => s.get("file")),
    tx<FileRecord>("files", "readonly", (s) => s.get("result")),
  ]);
  if (!meta) return null;
  return {
    ...meta,
    file: file ? { name: file.name, size: file.size, bytes: file.bytes } : null,
    result: result && result.report ? { bytes: result.bytes, report: result.report, name: result.name } : null,
  };
}

/* Tệp/kết quả có thể tới 80 MB: chỉ ghi lại khi thay đổi (so theo tham chiếu),
   còn tiến trình (nhẹ) ghi liên tục. */
let writtenFile: Uint8Array | null = null;
let writtenResult: Uint8Array | null = null;

/** Ghi bản lưu. Lỗi quota/chặn lưu trữ thì bỏ qua, web vẫn chạy bình thường. */
export async function saveJob(snap: JobSnapshot): Promise<void> {
  const { file, result, ...meta } = snap;
  await tx("jobs", "readwrite", (s) => s.put(meta));
  const fb = file?.bytes ?? null;
  if (fb !== writtenFile) {
    writtenFile = fb;
    if (fb && file)
      await tx("files", "readwrite", (s) => s.put({ id: "file", name: file.name, size: file.size, bytes: fb }));
    else await tx("files", "readwrite", (s) => s.delete("file"));
  }
  const rb = result?.bytes ?? null;
  if (rb !== writtenResult) {
    writtenResult = rb;
    if (rb && result)
      await tx("files", "readwrite", (s) =>
        s.put({ id: "result", name: result.name, size: rb.length, bytes: rb, report: result.report })
      );
    else await tx("files", "readwrite", (s) => s.delete("result"));
  }
}

/** Xoá bản lưu (nút "Bỏ bản lưu"). */
export async function clearJob(): Promise<void> {
  writtenFile = writtenResult = null;
  await tx("jobs", "readwrite", (s) => s.delete("current"));
  await tx("files", "readwrite", (s) => s.delete("file"));
  await tx("files", "readwrite", (s) => s.delete("result"));
}

/* ---------- Bộ nhớ đệm bản dịch: chạy tiếp không dịch lại đoạn đã xong ---------- */

interface CacheEntry {
  k: string;
  v: string;
  t: number;
}

/** Nạp tối đa `limit` mục mới nhất từ IndexedDB vào bộ nhớ. */
export async function cacheLoad(limit: number): Promise<[string, string][]> {
  const all = await tx<CacheEntry[]>("cache", "readonly", (s) => s.getAll());
  if (!all) return [];
  return all
    .sort((a, b) => b.t - a.t)
    .slice(0, limit)
    .map((e) => [e.k, e.v] as [string, string]);
}

/** Ghi một mục bộ nhớ đệm (gọi theo lô từ optimize.ts). */
export async function cacheStore(k: string, v: string): Promise<void> {
  await tx("cache", "readwrite", (s) => s.put({ k, v, t: Date.now() } satisfies CacheEntry));
}

/** Ghi nhiều mục trong MỘT transaction (nhanh hơn nhiều so với ghi từng mục). */
export async function cacheStoreMany(entries: [string, string][]): Promise<void> {
  if (!entries.length) return;
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const t = db.transaction("cache", "readwrite");
    const store = t.objectStore("cache");
    const t0 = Date.now();
    for (const [k, v] of entries) store.put({ k, v, t: t0 } satisfies CacheEntry);
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => resolve();
  });
}

/** Xoá các mục cũ nhất khi vượt giới hạn. */
export async function cacheTrim(limit: number): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const t = db.transaction("cache", "readwrite");
    const store = t.objectStore("cache");
    const req = store.getAll();
    req.onsuccess = () => {
      const all = ((req.result ?? []) as CacheEntry[]).sort((a, b) => a.t - b.t);
      for (const e of all.slice(0, Math.max(0, all.length - limit))) store.delete(e.k);
    };
    t.oncomplete = () => resolve();
    t.onerror = () => resolve();
  });
}
