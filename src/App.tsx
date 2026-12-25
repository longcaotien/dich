import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Preview, useDocument } from "./components/Preview";
import { executeJob, pickModel, type Engine, type JobConfig, type JobOutcome } from "./lib/execute";
import { ALL_CODES, labelForCode, LANGS } from "./lib/langs";
import {
  builtinErrorMessage,
  createBuiltin,
  hasBuiltinApi,
  detectDocumentLanguage,
  wantsBuiltin,
  type TextTranslator,
} from "./lib/local";
import type { Report } from "./lib/pipeline";
import { clearJob, emptyJob, loadJob, saveJob, type JobSnapshot, type JobStatus } from "./lib/store";
import { listModels } from "./lib/translate";
import type { WorkerIn, WorkerOut } from "./workers/jobWorker";

const ENGINES: { value: Engine; label: string; note: string }[] = [
  { value: "auto", label: "Tự động (không cần API)", note: "Ưu tiên trình dịch có sẵn của Chrome/Edge; nếu không có thì dùng M2M-100 (tải khoảng 630 MB lần đầu)." },
  { value: "browser", label: "Trình dịch Chrome/Edge", note: "Nhanh nhất. Cần Chrome 138+ hoặc Edge 148+ trên máy tính." },
  { value: "opus", label: "OPUS-MT (Transformers.js)", note: "Nhẹ (khoảng 100 MB mỗi chiều) và nhanh, nhưng kém chính xác hơn, nhất là tiêu đề ngắn. Chưa dịch sang Nhật, Hàn, Thái, Bồ Đào Nha." },
  { value: "m2m", label: "M2M-100 (Transformers.js)", note: "Đủ mọi ngôn ngữ trong danh sách. Tải khoảng 630 MB một lần, chạy chậm hơn." },
  { value: "api", label: "API (tương thích OpenAI)", note: "Cần API key. Hỗ trợ thuật ngữ riêng và rút gọn đoạn dài." },
];

const DEFAULT_BASE = "https://api-a6api.asia/v1";

/** "1-3, 5" → [0,1,2,4]; chuỗi rỗng → null (tất cả) */
function parsePages(input: string, total: number): number[] | null {
  if (!input.trim()) return null;
  const set = new Set<number>();
  for (const part of input.split(",")) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) throw new Error(`Khoảng trang không hợp lệ: "${part.trim()}"`);
    const a = +m[1];
    const b = +(m[2] ?? m[1]);
    for (let p = Math.max(1, Math.min(a, b)); p <= Math.min(total, Math.max(a, b)); p++) set.add(p - 1);
  }
  if (!set.size) throw new Error("Khoảng trang nằm ngoài tài liệu.");
  return [...set].sort((x, y) => x - y);
}

const load = (k: string, d = "") => {
  try {
    return localStorage.getItem(`pdftr.${k}`) ?? d;
  } catch {
    return d;
  }
};
const save = (k: string, v: string) => {
  try {
    localStorage.setItem(`pdftr.${k}`, v);
  } catch {
    /* trình duyệt chặn lưu trữ */
  }
};

const inputCls =
  "w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-indigo-400 focus:ring-4 focus:ring-indigo-100";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-semibold text-slate-600">{label}</span>
      {children}
    </label>
  );
}

/** Worker không khởi động được (trình duyệt không hỗ trợ) → chạy trên luồng chính. */
class WorkerBootError extends Error {}

/** Safari không hỗ trợ Worker lồng nhau/OffscreenCanvas trong Worker: chạy trên luồng chính cho chắc. */
function canUseWorker(): boolean {
  if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") return false;
  const ua = navigator.userAgent;
  const isSafari = /Safari/.test(ua) && !/(Chrome|Chromium|Edg|Firefox)/.test(ua);
  return !isSafari;
}

const fmtTime = (t: number) =>
  new Date(t).toLocaleString("vi-VN", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });

export default function App() {
  const [baseUrl, setBaseUrl] = useState(() => load("base", DEFAULT_BASE));
  const [remember, setRemember] = useState(() => load("remember") === "1");
  const [apiKey, setApiKey] = useState(() => load("key"));
  const [showKey, setShowKey] = useState(false);
  const [model, setModel] = useState(() => load("model"));
  const [models, setModels] = useState<string[]>([]);
  const [apiStatus, setApiStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [checking, setChecking] = useState(false);

  const [engine, setEngine] = useState<Engine>(() => {
    const saved = load("engine", load("key") ? "api" : "auto");
    return ENGINES.some((e) => e.value === saved) ? (saved as Engine) : "auto";
  });

  const [source, setSource] = useState("auto");
  const [target, setTarget] = useState(() => load("target", "vi"));
  const [pages, setPages] = useState("");
  const [password, setPassword] = useState("");
  const [glossary, setGlossary] = useState("");

  const [file, setFile] = useState<{ name: string; size: number; bytes: Uint8Array } | null>(null);
  const [result, setResult] = useState<{ bytes: Uint8Array; report: Report; url: string; name: string } | null>(null);
  const [progress, setProgress] = useState<{ percent: number; message: string } | null>(null);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  /** Thông tin bản lưu được khôi phục khi mở trang (null = không có). */
  const [restored, setRestored] = useState<{ status: JobStatus; when: number } | null>(null);

  const abort = useRef<AbortController | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const pendingReject = useRef<((e: Error) => void) | null>(null);
  /** Bản sao mới nhất của bản lưu — mọi thay đổi đều đi qua đây rồi ghi xuống IndexedDB. */
  const jobRef = useRef<JobSnapshot>(emptyJob());
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSave = useRef(0);
  const restoredOnce = useRef(false);
  const resumedOnce = useRef(false);
  const autoResume = useRef(false);

  const original = useDocument(file?.bytes ?? null, password);
  const translated = useDocument(result?.bytes ?? null, password);
  const busy = progress !== null;

  const persistNow = () => {
    lastSave.current = Date.now();
    void saveJob(jobRef.current);
  };
  /** Ghi ngay nếu đã lâu, không thì hẹn 500 ms (tiến trình cập nhật liên tục). */
  const persistSoon = () => {
    if (Date.now() - lastSave.current > 500) return persistNow();
    if (saveTimer.current) return;
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      persistNow();
    }, 500);
  };
  const updateJob = (patch: Partial<JobSnapshot>) => {
    jobRef.current = { ...jobRef.current, ...patch, updatedAt: Date.now() };
  };

  useEffect(() => {
    save("engine", engine);
    save("base", baseUrl);
    save("model", model);
    save("target", target);
    save("remember", remember ? "1" : "0");
    save("key", remember ? apiKey : "");
  }, [engine, baseUrl, model, target, remember, apiKey]);

  useEffect(() => () => void (result && URL.revokeObjectURL(result.url)), [result]);

  /* ----- Khôi phục bản lưu khi mở trang ----- */
  useEffect(() => {
    if (restoredOnce.current) return;
    restoredOnce.current = true;
    void loadJob().then((snap) => {
      if (!snap) return;
      jobRef.current = snap;
      const s = snap.settings;
      if (ENGINES.some((e) => e.value === s.engine)) setEngine(s.engine as Engine);
      setSource(s.source || "auto");
      setTarget(s.target || "vi");
      setPages(s.pages ?? "");
      setGlossary(s.glossary ?? "");
      if (s.baseUrl) setBaseUrl(s.baseUrl);
      if (s.model) setModel(s.model);
      if (snap.file) setFile({ name: snap.file.name, size: snap.file.size, bytes: snap.file.bytes });
      if (snap.result) {
        const url = URL.createObjectURL(new Blob([snap.result.bytes as BlobPart], { type: "application/pdf" }));
        setResult({ bytes: snap.result.bytes, report: snap.result.report, url, name: snap.result.name });
      }
      if (snap.status === "running" && snap.progress) setProgress(snap.progress);
      if (snap.status === "error" && snap.error) setError(snap.error);
      setRestored({ status: snap.status, when: snap.updatedAt });
      // Phiên đang dở: tự chạy tiếp ngay khi tệp sẵn sàng (không cần bấm lại).
      if (snap.status === "running" && snap.file) autoResume.current = true;
    });
  }, []);

  /* ----- Tự chạy tiếp phiên đang dở ----- */
  useEffect(() => {
    if (autoResume.current && !resumedOnce.current && original.doc && !busy) {
      resumedOnce.current = true;
      void start();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [original.doc, busy]);

  /* ----- Giữ màn hình sáng trong lúc dịch ----- */
  useEffect(() => {
    if (!busy) return;
    let lock: { release?: () => Promise<void> } | null = null;
    const acquire = async () => {
      try {
        lock = await (navigator as any).wakeLock?.request("screen");
      } catch {
        /* trình duyệt không hỗ trợ hoặc bị từ chối */
      }
    };
    void acquire();
    const onVis = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      void lock?.release?.().catch(() => {});
    };
  }, [busy]);

  /* ----- Ghi bản lưu ngay khi ẩn/đóng trang ----- */
  useEffect(() => {
    const flush = () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      persistNow();
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lang = useMemo(() => LANGS.find((l) => l.code === target) ?? LANGS[0], [target]);

  const connect = async () => {
    if (!apiKey.trim()) throw new Error("Vui lòng nhập API key.");
    const list = await listModels(baseUrl, apiKey);
    setModels(list);
    const chosen = model && list.includes(model) ? model : pickModel(list);
    setModel(chosen);
    return chosen;
  };

  const check = async () => {
    setChecking(true);
    setApiStatus(null);
    try {
      await connect();
      setApiStatus({ ok: true, text: "Kết nối thành công. Hãy chọn model." });
    } catch (e) {
      setApiStatus({ ok: false, text: (e as Error).message });
    } finally {
      setChecking(false);
    }
  };

  const openFile = async (f: File | undefined) => {
    if (!f || busy) return;
    setError("");
    setResult(null);
    setRestored(null);
    if (f.type !== "application/pdf" && !/\.pdf$/i.test(f.name)) {
      setError("Vui lòng chọn tệp PDF.");
      return;
    }
    if (f.size > 80 * 1024 * 1024) {
      setError("Tệp quá lớn (tối đa 80 MB).");
      return;
    }
    const bytes = new Uint8Array(await f.arrayBuffer());
    setFile({ name: f.name, size: f.size, bytes });
    updateJob({
      status: "idle",
      file: { name: f.name, size: f.size, bytes },
      settings: { engine, source, target, pages, glossary, baseUrl, model },
      progress: null,
      result: null,
      error: "",
      startedAt: null,
      finishedAt: null,
    });
    persistNow();
  };

  /** Chạy dịch trong Web Worker; worker không khởi động được thì chạy trên luồng chính. */
  const runInWorker = (
    cfg: JobConfig,
    onProgress: (percent: number, message: string) => void,
    builtin?: TextTranslator,
    signal?: AbortSignal
  ) =>
    new Promise<JobOutcome>((resolve, reject) => {
      const w = new Worker(new URL("./workers/jobWorker.ts", import.meta.url), { type: "module" });
      workerRef.current = w;
      let ready = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        w.onmessage = w.onerror = null;
        pendingReject.current = null;
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        w.terminate();
        workerRef.current = null;
        fn();
      };
      // Không nhận được tín hiệu nào trong 180 giây → coi như treo.
      const armWatchdog = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(
          () =>
            finish(() =>
              ready
                ? reject(new Error("Worker dịch không phản hồi. Hãy thử lại."))
                : reject(new WorkerBootError())
            ),
          180_000
        );
      };
      armWatchdog();
      const bootTimer = setTimeout(() => finish(() => reject(new WorkerBootError())), 30_000);
      pendingReject.current = (e) => finish(() => reject(e));
      w.onmessage = ({ data }: MessageEvent<WorkerOut>) => {
        armWatchdog();
        if (data.type === "ready") {
          ready = true;
          clearTimeout(bootTimer);
        } else if (data.type === "progress") onProgress(data.percent, data.message);
        else if (data.type === "translate") {
          const { id, text } = data;
          const reply = (r: { text?: string; error?: string }) =>
            w.postMessage({ type: "translated", id, ...r } satisfies WorkerIn);
          void builtin!(text, signal).then(
            (t) => reply({ text: t }),
            (e) => reply({ error: (e as Error).message })
          );
        } else if (data.type === "done")
          finish(() => resolve({ bytes: data.bytes, report: data.report, engineName: data.engineName }));
        else if (data.type === "error") finish(() => reject(new Error(data.message)));
      };
      w.onerror = () =>
        finish(() => (ready ? reject(new Error("Worker dịch gặp lỗi.")) : reject(new WorkerBootError())));
      const copy = cfg.bytes.slice();
      w.postMessage({ type: "start", config: { ...cfg, bytes: copy } } satisfies WorkerIn, [copy.buffer]);
    });

  const runOnMainThread = async (
    cfg: JobConfig,
    onProgress: (percent: number, message: string) => void,
    controller: AbortController,
    builtin?: TextTranslator
  ) => {
    const outcome = await executeJob(
      cfg,
      (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h }),
      onProgress,
      controller.signal,
      builtin
    );
    // Đã bấm huỷ trong lúc chạy: không được coi là hoàn tất.
    if (controller.signal.aborted) {
      const e = new Error("Đã huỷ");
      e.name = "AbortError";
      throw e;
    }
    return outcome;
  };

  const runJob = async (cfg: JobConfig, onProgress: (percent: number, message: string) => void) => {
    const controller = new AbortController();
    abort.current = controller;

    // Trình dịch của trình duyệt chỉ có trên luồng chính và phải được tạo sớm, ngay sau cú nhấp.
    let builtin: TextTranslator | undefined;
    let destroy: (() => void) | undefined;
    let fallbackReason = "";
    const engine = cfg.engine;
    if (engine !== "api" && wantsBuiltin(engine) && hasBuiltinApi()) {
      const src = cfg.srcCode ?? (await detectDocumentLanguage(original.doc, ALL_CODES));
      if (src !== cfg.targetCode) {
        const r = await createBuiltin(src, cfg.targetCode, controller.signal, (m) => onProgress(1, m));
        if (r.ok) {
          builtin = r.translate;
          destroy = r.destroy;
          cfg = { ...cfg, srcCode: src, sourceLabel: labelForCode(src), useBuiltin: true };
        } else if (engine === "browser") throw new Error(builtinErrorMessage(r, src, cfg.targetCode));
        else fallbackReason = r.detail ?? "không hỗ trợ cặp ngôn ngữ này";
      }
    }
    if (controller.signal.aborted) throw new DOMException("Đã huỷ", "AbortError");

    try {
      let outcome: JobOutcome | undefined;
      if (canUseWorker()) {
        try {
          outcome = await runInWorker(cfg, onProgress, builtin, controller.signal);
        } catch (e) {
          if (!(e instanceof WorkerBootError)) throw e;
          // Worker không khởi động được → chạy trên luồng chính.
        }
      }
      outcome ??= await runOnMainThread(cfg, onProgress, controller, builtin);
      if (fallbackReason)
        outcome.report.warnings.unshift(`Không dùng được trình dịch của trình duyệt (${fallbackReason}).`);
      return outcome;
    } finally {
      destroy?.();
    }
  };

  const cancelJob = () => {
    workerRef.current?.postMessage({ type: "cancel" } satisfies WorkerIn);
    workerRef.current?.terminate();
    workerRef.current = null;
    abort.current?.abort();
    const e = new Error("Đã huỷ");
    e.name = "AbortError";
    pendingReject.current?.(e);
    pendingReject.current = null;
  };

  const discard = () => {
    if (busy) return;
    void clearJob();
    jobRef.current = emptyJob();
    setFile(null);
    setResult(null);
    setProgress(null);
    setError("");
    setRestored(null);
    autoResume.current = false;
  };

  const start = async () => {
    if (!file || !original.doc || busy) return;
    setError("");
    setResult(null);
    setRestored(null);
    if ("Notification" in window && Notification.permission === "default") void Notification.requestPermission();
    let cfg: JobConfig;
    try {
      cfg = {
        bytes: file.bytes,
        password: password || undefined,
        engine,
        srcCode: LANGS.find((l) => l.value === source)?.code,
        sourceLabel: source === "auto" ? "the source language (auto-detect)" : source,
        targetCode: lang.code,
        targetLabel: lang.value,
        script: lang.script,
        pages: parsePages(pages, original.doc.numPages),
        glossary,
        baseUrl,
        apiKey,
        model,
      };
    } catch (e) {
      const message = (e as Error).message;
      setError(message);
      updateJob({ status: "error", error: message, finishedAt: Date.now() });
      persistNow();
      return;
    }
    updateJob({
      status: "running",
      file: { name: file.name, size: file.size, bytes: file.bytes },
      settings: { engine, source, target, pages, glossary, baseUrl, model },
      progress: { percent: 0, message: "Đang chuẩn bị…" },
      result: null,
      error: "",
      startedAt: Date.now(),
      finishedAt: null,
    });
    persistNow();
    setProgress({ percent: 0, message: "Đang chuẩn bị…" });
    try {
      const outcome = await runJob(cfg, (percent, message) => {
        setProgress({ percent, message });
        updateJob({ progress: { percent, message } });
        persistSoon();
      });
      if (outcome.engineName) outcome.report.warnings.unshift(`Bộ máy dịch đã dùng: ${outcome.engineName}.`);
      const url = URL.createObjectURL(new Blob([outcome.bytes as BlobPart], { type: "application/pdf" }));
      const name = `${file.name.replace(/\.pdf$/i, "")}_${lang.code}.pdf`;
      setResult({ bytes: outcome.bytes, report: outcome.report, url, name });
      updateJob({
        status: "done",
        progress: { percent: 100, message: "Hoàn tất" },
        result: { bytes: outcome.bytes, report: outcome.report, name },
        finishedAt: Date.now(),
      });
      persistNow();
      if (document.hidden && "Notification" in window && Notification.permission === "granted") {
        try {
          new Notification("PDF Lingua — dịch xong", { body: `Đã dịch xong ${name}. Mở lại trang để tải xuống.` });
        } catch {
          /* trình duyệt không cho thông báo */
        }
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") {
        updateJob({ status: "cancelled", finishedAt: Date.now() });
      } else {
        const message = (e as Error).message || "Đã xảy ra lỗi.";
        setError(message);
        updateJob({ status: "error", error: message, finishedAt: Date.now() });
      }
      persistNow();
    } finally {
      setProgress(null);
      abort.current = null;
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="relative overflow-hidden bg-slate-950 pb-24 pt-8 text-white">
        <div className="pointer-events-none absolute -left-20 -top-32 h-96 w-96 rounded-full bg-indigo-600/40 blur-3xl" />
        <div className="pointer-events-none absolute -right-10 top-0 h-80 w-80 rounded-full bg-fuchsia-600/30 blur-3xl" />
        <div className="relative mx-auto max-w-7xl px-4 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="grid h-11 w-11 place-items-center rounded-2xl bg-gradient-to-br from-indigo-400 to-fuchsia-500 text-lg font-black shadow-lg">
              文A
            </div>
            <span className="text-lg font-semibold tracking-tight">PDF Lingua</span>
          </div>
          <h1 className="mt-8 max-w-3xl text-3xl font-bold leading-tight tracking-tight sm:text-5xl">
            Dịch PDF,{" "}
            <span className="bg-gradient-to-r from-indigo-300 to-fuchsia-300 bg-clip-text text-transparent">giữ nguyên bố cục</span>
          </h1>
          <p className="mt-3 max-w-2xl text-slate-300">
            Hình ảnh, bảng, nền, liên kết và ô biểu mẫu được giữ lại. Chữ dịch được tự động ngắt dòng và co cỡ để không chồng
            lấn, không tràn khung.
          </p>
        </div>
      </header>

      <main className="relative mx-auto -mt-16 grid max-w-7xl gap-6 px-4 pb-16 sm:px-6 lg:grid-cols-[360px_1fr]">
        {restored && (
          <div
            className={`rounded-2xl border p-4 shadow-sm lg:col-span-2 ${
              restored.status === "done"
                ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                : restored.status === "error"
                  ? "border-rose-200 bg-rose-50 text-rose-900"
                  : restored.status === "running"
                    ? "border-indigo-200 bg-indigo-50 text-indigo-900"
                    : "border-slate-200 bg-white text-slate-700"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm">
                {restored.status === "running" && (
                  <>
                    ⏳ <strong>Đã khôi phục phiên dịch đang dở</strong> (lưu lúc {fmtTime(restored.when)}) — đang tự chạy tiếp,
                    không cần làm gì thêm.
                  </>
                )}
                {restored.status === "done" && (
                  <>
                    ✅ <strong>Đã khôi phục bản dịch hoàn thành</strong> lúc {fmtTime(restored.when)} — cuộn xuống để xem và
                    tải xuống.
                  </>
                )}
                {restored.status === "error" && (
                  <>
                    ⚠️ <strong>Lần dịch trước chưa hoàn thành</strong> (lưu lúc {fmtTime(restored.when)}). Tệp và cài đặt đã
                    được giữ lại — bấm “Chạy lại” để tiếp tục.
                  </>
                )}
                {restored.status === "cancelled" && (
                  <>
                    Phiên dịch trước đã bị huỷ (lưu lúc {fmtTime(restored.when)}). Tệp và cài đặt vẫn còn — bấm “Chạy lại”
                    khi sẵn sàng.
                  </>
                )}
                {restored.status === "idle" && (
                  <>
                    📄 <strong>Đã khôi phục tệp đã chọn</strong> (lưu lúc {fmtTime(restored.when)}).
                  </>
                )}
              </p>
              <div className="flex gap-2">
                {(restored.status === "error" || restored.status === "cancelled") && (
                  <button
                    type="button"
                    onClick={start}
                    disabled={!original.doc || busy}
                    className="rounded-xl bg-slate-900 px-3 py-1.5 text-sm font-semibold text-white hover:bg-slate-700 disabled:opacity-40"
                  >
                    Chạy lại
                  </button>
                )}
                {restored.status === "done" && result && (
                  <a
                    href={result.url}
                    download={result.name}
                    className="rounded-xl bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-500"
                  >
                    ⬇ Tải xuống
                  </a>
                )}
                <button
                  type="button"
                  onClick={discard}
                  disabled={busy}
                  className="rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                >
                  Bỏ bản lưu
                </button>
              </div>
            </div>
          </div>
        )}

        <aside className="space-y-6">
          <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-lg shadow-slate-200/60">
            <h2 className="font-semibold">1. Bộ máy dịch</h2>
            <Field label="Cách dịch">
              <select className={inputCls} value={engine} disabled={busy} onChange={(e) => setEngine(e.target.value as Engine)}>
                {ENGINES.map((e) => (
                  <option key={e.value} value={e.value}>
                    {e.label}
                  </option>
                ))}
              </select>
            </Field>
            <p className="text-xs text-slate-500">{ENGINES.find((e) => e.value === engine)!.note}</p>
            {engine === "api" && (
              <>
            <Field label="Địa chỉ API">
              <input className={inputCls} value={baseUrl} autoComplete="off" name="api-base-url" onChange={(e) => setBaseUrl(e.target.value)} />
            </Field>
            <Field label="API key">
              <div className="relative">
                <input
                  className={`${inputCls} pr-14`}
                  type={showKey ? "text" : "password"}
                  autoComplete="new-password"
                  name="llm-api-token"
                  readOnly onFocus={(e) => (e.currentTarget.readOnly = false)}
                  value={apiKey}
                  placeholder="sk-…"
                  onChange={(e) => setApiKey(e.target.value)}
                />
                <button
                  type="button"
                  className="absolute inset-y-0 right-3 text-xs font-semibold text-indigo-600"
                  onClick={() => setShowKey(!showKey)}
                >
                  {showKey ? "Ẩn" : "Hiện"}
                </button>
              </div>
            </Field>
            <label className="flex items-center gap-2 text-xs text-slate-500">
              <input type="checkbox" className="accent-indigo-600" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              Ghi nhớ key trên trình duyệt này
            </label>
            <Field label="Model">
              <div className="flex gap-2">
                {models.length ? (
                  <select className={inputCls} value={model} onChange={(e) => setModel(e.target.value)}>
                    {models.map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    className={inputCls}
                    value={model}
                    placeholder="Tự chọn nếu để trống"
                    onChange={(e) => setModel(e.target.value)}
                  />
                )}
                <button
                  type="button"
                  onClick={check}
                  disabled={checking}
                  className="shrink-0 rounded-xl bg-slate-900 px-3 text-sm font-semibold text-white hover:bg-slate-700 disabled:opacity-50"
                >
                  {checking ? "…" : "Kiểm tra"}
                </button>
              </div>
            </Field>
            {apiStatus && <p className={`text-xs ${apiStatus.ok ? "text-emerald-600" : "text-rose-600"}`}>{apiStatus.text}</p>}
              </>
            )}
          </section>

          <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="font-semibold">2. Tuỳ chọn dịch</h2>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Từ">
                <select className={inputCls} value={source} onChange={(e) => setSource(e.target.value)}>
                  <option value="auto">Tự nhận diện</option>
                  {LANGS.map((l) => (
                    <option key={l.code} value={l.value}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Sang">
                <select className={inputCls} value={target} onChange={(e) => setTarget(e.target.value)}>
                  {LANGS.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Trang cần dịch">
                <input
                  className={inputCls}
                  value={pages}
                  placeholder="Tất cả (vd 1-3,5)"
                  autoComplete="off"
                  name="page-range"
                  readOnly onFocus={(e) => (e.currentTarget.readOnly = false)}
                  onChange={(e) => setPages(e.target.value)}
                />
              </Field>
              <Field label="Mật khẩu PDF">
                <input
                  className={inputCls}
                  type="password"
                  autoComplete="new-password"
                  name="pdf-open-secret"
                  readOnly onFocus={(e) => (e.currentTarget.readOnly = false)}
                  value={password}
                  placeholder="Nếu có"
                  onChange={(e) => setPassword(e.target.value)}
                />
              </Field>
            </div>
            {engine === "api" && (
            <Field label="Thuật ngữ / yêu cầu riêng">
              <textarea
                className={`${inputCls} h-20 resize-none`}
                autoComplete="off"
                value={glossary}
                placeholder="Ví dụ: 'Invoice' → 'Hoá đơn'; văn phong trang trọng"
                onChange={(e) => setGlossary(e.target.value)}
              />
            </Field>
            )}
          </section>
        </aside>

        <div className="min-w-0 space-y-6">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-lg shadow-slate-200/60">
            <input
              ref={picker}
              type="file"
              accept="application/pdf,.pdf"
              className="hidden"
              onChange={(e) => {
                openFile(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => picker.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                openFile(e.dataTransfer.files[0]);
              }}
              className={`flex w-full flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 text-center transition ${
                file ? "py-5" : "py-16"
              } ${dragging ? "border-indigo-500 bg-indigo-50" : "border-slate-300 hover:border-indigo-400 hover:bg-slate-50"}`}
            >
              {!file && <span className="mb-3 text-4xl">📄</span>}
              <span className="max-w-full truncate font-semibold">{file ? file.name : "Kéo thả tệp PDF vào đây"}</span>
              <span className="mt-1 text-sm text-slate-500">
                {file
                  ? `${(file.size / 1024 / 1024).toFixed(2)} MB${original.doc ? ` · ${original.doc.numPages} trang` : ""} · Nhấn để đổi tệp`
                  : "hoặc nhấn để chọn tệp (tối đa 80 MB)"}
              </span>
            </button>

            {(error || original.error) && (
              <p role="alert" className="mt-4 rounded-xl bg-rose-50 px-4 py-3 text-sm text-rose-700">
                {error || original.error}
              </p>
            )}

            {progress ? (
              <div className="mt-4">
                <div className="mb-2 flex justify-between gap-3 text-sm">
                  <span className="text-slate-600">{progress.message}</span>
                  <span className="font-semibold tabular-nums">{Math.round(progress.percent)}%</span>
                </div>
                <div className="h-2.5 overflow-hidden rounded-full bg-slate-100">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-fuchsia-500 transition-all duration-500"
                    style={{ width: `${progress.percent}%` }}
                  />
                </div>
                <p className="mt-2 text-xs text-slate-500">
                  💡 Có thể chuyển tab, thu nhỏ hoặc khoá màn hình — dịch vẫn chạy nền. Nếu đóng hẳn tab, mở lại trang sẽ tự
                  chạy tiếp (đoạn đã dịch sẽ được dùng lại từ bộ nhớ đệm).
                </p>
                <button type="button" className="mt-3 text-sm font-semibold text-rose-600" onClick={cancelJob}>
                  Huỷ dịch
                </button>
              </div>
            ) : (
              <div className="mt-4 flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={start}
                  disabled={!original.doc}
                  className="flex-1 rounded-xl bg-gradient-to-r from-indigo-600 to-fuchsia-600 px-5 py-3 font-semibold text-white shadow-lg shadow-indigo-200 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none"
                >
                  {result ? "Dịch lại" : "Bắt đầu dịch"}
                </button>
                {result && (
                  <a
                    href={result.url}
                    download={result.name}
                    className="flex-1 rounded-xl bg-emerald-600 px-5 py-3 text-center font-semibold text-white shadow-lg shadow-emerald-200 hover:bg-emerald-500"
                  >
                    ⬇ Tải PDF đã dịch
                  </a>
                )}
              </div>
            )}

            {result && (
              <div className="mt-4">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {[
                    ["Trang", result.report.pages],
                    ["Đoạn đã dịch", `${result.report.translated}/${result.report.blocks}`],
                    ["Ảnh giữ lại", result.report.images],
                    ["Ô biểu mẫu", result.report.formFields],
                  ].map(([label, value]) => (
                    <div key={label} className="rounded-xl bg-slate-50 px-3 py-2.5">
                      <p className="text-lg font-bold tabular-nums">{value}</p>
                      <p className="text-xs text-slate-500">{label}</p>
                    </div>
                  ))}
                </div>
                {(result.report.warnings.length > 0 || result.report.shrunk > 0) && (
                  <ul className="mt-3 space-y-1 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-800">
                    {result.report.shrunk > 0 && <li>{result.report.shrunk} đoạn phải giảm cỡ chữ đáng kể để vừa khung.</li>}
                    {result.report.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>

          {original.doc ? (
            <Preview original={original.doc} result={translated.doc} />
          ) : (
            <section className="grid gap-4 sm:grid-cols-3">
              {[
                ["🖼️", "Giữ nguyên hình ảnh", "Chỉ lệnh vẽ chữ được thay thế; ảnh và đồ hoạ vector không bị nén lại."],
                ["📐", "Chống chồng và tràn chữ", "Đo từng dòng bằng đúng font sẽ in, tránh đường kẻ, ảnh và ô nhập liệu."],
                ["📝", "Giữ biểu mẫu", "Ô nhập, hộp chọn và liên kết vẫn hoạt động như tệp gốc."],
              ].map(([icon, title, text]) => (
                <div key={title} className="rounded-2xl border border-slate-200 bg-white p-5">
                  <div className="text-2xl">{icon}</div>
                  <h3 className="mt-2 font-semibold">{title}</h3>
                  <p className="mt-1 text-sm text-slate-500">{text}</p>
                </div>
              ))}
            </section>
          )}
          <p className="text-center text-xs text-slate-400">
            PDF được xử lý ngay trong trình duyệt.{" "}
            {engine === "api" ? "Chỉ phần văn bản được gửi tới API để dịch." : "Nội dung tài liệu không được gửi đi đâu."} Tệp quét
            dạng ảnh cần OCR trước. Tiến trình và kết quả được lưu tự động trên máy này — đóng tab rồi mở lại, web sẽ tự chạy
            tiếp.
          </p>
        </div>
      </main>
    </div>
  );
}
