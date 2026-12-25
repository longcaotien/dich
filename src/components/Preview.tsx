import { useEffect, useRef, useState } from "react";
import { pdfjs, PDFJS_PARAMS } from "../lib/pdfjs";

export function useDocument(bytes: Uint8Array | null, password: string) {
  const [doc, setDoc] = useState<any>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setDoc(null);
    setError("");
    if (!bytes) return;
    let alive = true;
    const task = pdfjs.getDocument({ data: bytes.slice(), password, ...PDFJS_PARAMS });
    task.promise.then(
      (d) => alive && setDoc(d),
      (e) =>
        alive &&
        setError(e?.name === "PasswordException" ? "Tệp được bảo vệ – hãy nhập mật khẩu PDF." : `Không mở được PDF: ${e.message}`)
    );
    return () => {
      alive = false;
      task.destroy();
    };
  }, [bytes, password]);
  return { doc, error };
}

function PageCanvas({ doc, page, zoom }: { doc: any; page: number; zoom: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!doc || !width || page > doc.numPages) return;
    let task: any;
    let cancelled = false;
    (async () => {
      const p = await doc.getPage(page);
      if (cancelled) return;
      const base = p.getViewport({ scale: 1 });
      const cssScale = ((width - 32) / base.width) * zoom;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = p.getViewport({ scale: cssScale * dpr });
      // Vẽ ra canvas phụ rồi chép sang để tránh hai lần render đè lên nhau
      const off = document.createElement("canvas");
      off.width = viewport.width;
      off.height = viewport.height;
      task = p.render({ canvasContext: off.getContext("2d")!, viewport });
      await task.promise;
      const canvas = ref.current;
      if (!canvas || cancelled) return;
      canvas.width = off.width;
      canvas.height = off.height;
      canvas.style.width = `${off.width / dpr}px`;
      canvas.getContext("2d")!.drawImage(off, 0, 0);
    })().catch(() => {});
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [doc, page, width, zoom]);

  return (
    <div ref={box} className="h-[68vh] min-h-96 overflow-auto rounded-xl bg-slate-200/70 p-4">
      <canvas ref={ref} className="mx-auto block bg-white shadow-xl shadow-slate-400/40" />
    </div>
  );
}

export function Preview({ original, result }: { original: any; result: any }) {
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const total: number = original?.numPages ?? 0;
  useEffect(() => setPage(1), [original]);
  if (!original) return null;

  const button =
    "h-9 min-w-9 rounded-lg border border-slate-200 bg-white px-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40";

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button className={button} disabled={page <= 1} onClick={() => setPage(page - 1)} aria-label="Trang trước">
            ‹
          </button>
          <span className="text-sm tabular-nums text-slate-600">
            Trang {page} / {total}
          </span>
          <button className={button} disabled={page >= total} onClick={() => setPage(page + 1)} aria-label="Trang sau">
            ›
          </button>
        </div>
        <div className="flex items-center gap-2">
          <button className={button} onClick={() => setZoom(Math.max(0.5, zoom - 0.25))} aria-label="Thu nhỏ">
            −
          </button>
          <span className="w-12 text-center text-sm tabular-nums text-slate-600">{Math.round(zoom * 100)}%</span>
          <button className={button} onClick={() => setZoom(Math.min(3, zoom + 0.25))} aria-label="Phóng to">
            +
          </button>
        </div>
      </div>
      <div className={`grid gap-4 ${result ? "lg:grid-cols-2" : ""}`}>
        <div className="min-w-0">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">Bản gốc</p>
          <PageCanvas doc={original} page={page} zoom={zoom} />
        </div>
        {result && (
          <div className="min-w-0">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-indigo-600">Bản dịch</p>
            <PageCanvas doc={result} page={page} zoom={zoom} />
          </div>
        )}
      </div>
    </section>
  );
}
