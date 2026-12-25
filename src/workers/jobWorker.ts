/**
 * Chạy dịch trong Web Worker: chuyển tab / thu nhỏ / khoá màn hình vẫn chạy,
 * giao diện không bị đơ. (Đóng hẳn tab thì trình duyệt dừng JS — mở lại trang
 * sẽ tự chạy tiếp nhờ bản lưu IndexedDB, xem src/lib/store.ts.)
 */
import { executeJob, type JobConfig } from "../lib/execute";
import type { Report } from "../lib/pipeline";

export type WorkerIn =
  | { type: "start"; config: JobConfig }
  | { type: "cancel" }
  | { type: "translated"; id: number; text?: string; error?: string };

export type WorkerOut =
  | { type: "ready" }
  /** nhờ luồng chính dịch một câu bằng trình dịch của trình duyệt */
  | { type: "translate"; id: number; text: string }
  | { type: "progress"; percent: number; message: string }
  | { type: "done"; bytes: Uint8Array; report: Report; engineName: string }
  | { type: "error"; message: string };

const post = (m: WorkerOut, transfer?: Transferable[]) => self.postMessage(m, { transfer: transfer ?? [] });

// Báo ngay khi worker khởi động xong để luồng chính biết mà không cần dự phòng.
post({ type: "ready" });

let controller: AbortController | null = null;

const waiting = new Map<number, { resolve: (t: string) => void; reject: (e: Error) => void }>();
let requestId = 0;

const translateOnMainThread = (text: string) =>
  new Promise<string>((resolve, reject) => {
    const id = ++requestId;
    waiting.set(id, { resolve, reject });
    post({ type: "translate", id, text });
  });

self.onmessage = async ({ data }: MessageEvent<WorkerIn>) => {
  if (data.type === "cancel") {
    controller?.abort();
    for (const w of waiting.values()) w.reject(new DOMException("Đã huỷ", "AbortError"));
    waiting.clear();
    return;
  }
  if (data.type === "translated") {
    const w = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.text !== undefined) w?.resolve(data.text);
    else w?.reject(new Error(data.error));
    return;
  }
  controller = new AbortController();
  try {
    const outcome = await executeJob(
      data.config,
      (w, h) => new OffscreenCanvas(w, h),
      (percent, message) => post({ type: "progress", percent, message }),
      controller.signal,
      data.config.useBuiltin ? translateOnMainThread : undefined
    );
    post({ type: "done", bytes: outcome.bytes, report: outcome.report, engineName: outcome.engineName }, [
      outcome.bytes.buffer,
    ]);
  } catch (e) {
    post({
      type: "error",
      message: (e as Error).name === "AbortError" ? "Đã huỷ" : (e as Error).message || "Đã xảy ra lỗi.",
    });
  }
};
