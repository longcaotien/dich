/**
 * Chạy dịch trong Web Worker: chuyển tab / thu nhỏ / khoá màn hình vẫn chạy,
 * giao diện không bị đơ. (Đóng hẳn tab thì trình duyệt dừng JS — mở lại trang
 * sẽ tự chạy tiếp nhờ bản lưu IndexedDB, xem src/lib/store.ts.)
 */
import { executeJob, type JobConfig } from "../lib/execute";
import type { Report } from "../lib/pipeline";

export type WorkerIn = { type: "start"; config: JobConfig } | { type: "cancel" };

export type WorkerOut =
  | { type: "ready" }
  | { type: "progress"; percent: number; message: string }
  | { type: "done"; bytes: Uint8Array; report: Report; engineName: string }
  | { type: "error"; message: string };

const post = (m: WorkerOut, transfer?: Transferable[]) => self.postMessage(m, { transfer: transfer ?? [] });

// Báo ngay khi worker khởi động xong để luồng chính biết mà không cần dự phòng.
post({ type: "ready" });

let controller: AbortController | null = null;

self.onmessage = async ({ data }: MessageEvent<WorkerIn>) => {
  if (data.type === "cancel") {
    controller?.abort();
    return;
  }
  controller = new AbortController();
  try {
    const outcome = await executeJob(
      data.config,
      (w, h) => new OffscreenCanvas(w, h),
      (percent, message) => post({ type: "progress", percent, message }),
      controller.signal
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
