import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Preview, useDocument } from "./components/Preview";
import { pdfjs, PDFJS_PARAMS } from "./lib/pdfjs";
import { browserFetcher } from "./lib/fonts";
import { translatePdf, type Report } from "./lib/pipeline";
import { createTranslator, listModels } from "./lib/translate";
import { detectLanguage, prepareLocal, type LocalEngine } from "./lib/local";

type Engine = LocalEngine | "api";

const ENGINES: { value: Engine; label: string; note: string }[] = [
  { value: "auto", label: "Tự động (không cần API)", note: "Ưu tiên trình dịch có sẵn của Chrome/Edge; nếu không có thì dùng M2M-100 (tải khoảng 630 MB lần đầu)." },
  { value: "browser", label: "Trình dịch Chrome/Edge", note: "Nhanh nhất. Cần Chrome 138+ hoặc Edge 148+ trên máy tính." },
  { value: "opus", label: "OPUS-MT (Transformers.js)", note: "Nhẹ (khoảng 100 MB mỗi chiều) và nhanh, nhưng kém chính xác hơn, nhất là tiêu đề ngắn. Chưa dịch sang Nhật, Hàn, Thái, Bồ Đào Nha." },
  { value: "m2m", label: "M2M-100 (Transformers.js)", note: "Đủ mọi ngôn ngữ trong danh sách. Tải khoảng 630 MB một lần, chạy chậm hơn." },
  { value: "api", label: "API (tương thích OpenAI)", note: "Cần API key. Hỗ trợ thuật ngữ riêng và rút gọn đoạn dài." },
];

const DEFAULT_BASE = "https://api-a6api.asia/v1";

const LANGS = [
  { label: "Tiếng Việt", value: "Vietnamese (Tiếng Việt)", code: "vi", script: "latin" },
  { label: "Tiếng Anh", value: "English", code: "en", script: "latin" },
  { label: "Tiếng Trung (giản thể)", value: "Simplified Chinese", code: "zh", script: "sc" },
  { label: "Tiếng Nhật", value: "Japanese", code: "ja", script: "jp" },
  { label: "Tiếng Hàn", value: "Korean", code: "ko", script: "kr" },
  { label: "Tiếng Pháp", value: "French", code: "fr", script: "latin" },
  { label: "Tiếng Đức", value: "German", code: "de", script: "latin" },
  { label: "Tiếng Tây Ban Nha", value: "Spanish", code: "es", script: "latin" },
  { label: "Tiếng Bồ Đào Nha", value: "Portuguese", code: "pt", script: "latin" },
  { label: "Tiếng Ý", value: "Italian", code: "it", script: "latin" },
  { label: "Tiếng Nga", value: "Russian", code: "ru", script: "latin" },
  { label: "Tiếng Indonesia", value: "Indonesian", code: "id", script: "latin" },
  { label: "Tiếng Thái", value: "Thai", code: "th", script: "thai" },
] as const;

const PREFERRED = [/^gpt-4\.1-mini/, /^gpt-4o-mini/, /gemini.*flash/i, /^gpt-5.*mini/, /deepseek.*(chat|v\d)/i, /claude.*haiku/i, /^gpt-/];

function pickModel(models: string[]) {
  const usable = models.filter((m) => !/embed|image|tts|whisper|audio|realtime|video|moderation|rerank|dall|sora/i.test(m));
  for (const r of PREFERRED) {
    const m = usable.find((x) => r.test(x));
    if (m) return m;
  }
  return usable[0] ?? models[0] ?? "";
}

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
  const abort = useRef<AbortController | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  const original = useDocument(file?.bytes ?? null, password);
  const translated = useDocument(result?.bytes ?? null, password);
  const busy = progress !== null;

  useEffect(() => {
    save("engine", engine);
    save("base", baseUrl);
    save("model", model);
    save("target", target);
    save("remember", remember ? "1" : "0");
    save("key", remember ? apiKey : "");
  }, [engine, baseUrl, model, target, remember, apiKey]);

  useEffect(() => () => void (result && URL.revokeObjectURL(result.url)), [result]);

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
    if (f.type !== "application/pdf" && !/\.pdf$/i.test(f.name)) {
      setError("Vui lòng chọn tệp PDF.");
      return;
    }
    if (f.size > 80 * 1024 * 1024) {
      setError("Tệp quá lớn (tối đa 80 MB).");
      return;
    }
    setFile({ name: f.name, size: f.size, bytes: new Uint8Array(await f.arrayBuffer()) });
  };

  const start = async () => {
    if (!file || !original.doc) return;
    setError("");
    setResult(null);
    const controller = new AbortController();
    abort.current = controller;
    setProgress({ percent: 0, message: "Đang chuẩn bị…" });
    try {
      let translate;
      let engineName = "";
      let sourceLang = source === "auto" ? "the source language (auto-detect)" : source;
      if (engine === "api") {
        if (!apiKey.trim()) throw new Error("Vui lòng nhập API key.");
        const chosen = model.trim() || (await connect());
        if (!chosen) throw new Error("Vui lòng chọn model.");
        translate = createTranslator({ baseUrl, apiKey, model: chosen });
      } else {
        let src: string | undefined = LANGS.find((l) => l.value === source)?.code;
        if (!src) {
          let sample = "";
          for (let p = 1; p <= original.doc.numPages && sample.length < 2000; p++) {
            const content = await (await original.doc.getPage(p)).getTextContent();
            sample += content.items.map((i: any) => i.str ?? "").join(" ") + " ";
          }
          src = await detectLanguage(sample, LANGS.map((l) => l.code));
          sourceLang = LANGS.find((l) => l.code === src)!.value;
        }
        const prepared = await prepareLocal(engine, src, lang.code, controller.signal, (message) => {
          setProgress((p) => p && { ...p, message });
        });
        translate = prepared.translate;
        engineName = prepared.name;
      }
      const { bytes, report } = await translatePdf({
        bytes: file.bytes,
        pages: parsePages(pages, original.doc.numPages),
        password: password || undefined,
        script: lang.script,
        translate,
        options: {
          sourceLang,
          targetLang: lang.value,
          glossary,
          signal: controller.signal,
        },
        pdfjs,
        pdfjsParams: PDFJS_PARAMS,
        createCanvas: (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h }),
        fetchFont: browserFetcher,
        onProgress: (percent, message) => {
          setProgress({ percent, message });
        },
      });
      if (engineName) report.warnings.unshift(`Bộ máy dịch đã dùng: ${engineName}.`);
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/pdf" }));
      setResult({ bytes, report, url, name: `${file.name.replace(/\.pdf$/i, "")}_${lang.code}.pdf` });
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message || "Đã xảy ra lỗi.");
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
              <input className={inputCls} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
            </Field>
            <Field label="API key">
              <div className="relative">
                <input
                  className={`${inputCls} pr-14`}
                  type={showKey ? "text" : "password"}
                  value={apiKey}
                  placeholder="sk-…"
                  autoComplete="off"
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
                <input className={inputCls} value={pages} placeholder="Tất cả (vd 1-3,5)" onChange={(e) => setPages(e.target.value)} />
              </Field>
              <Field label="Mật khẩu PDF">
                <input
                  className={inputCls}
                  type="password"
                  value={password}
                  placeholder="Nếu có"
                  autoComplete="off"
                  onChange={(e) => setPassword(e.target.value)}
                />
              </Field>
            </div>
            {engine === "api" && (
            <Field label="Thuật ngữ / yêu cầu riêng">
              <textarea
                className={`${inputCls} h-20 resize-none`}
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
                <button type="button" className="mt-3 text-sm font-semibold text-rose-600" onClick={() => abort.current?.abort()}>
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
            dạng ảnh cần OCR trước.
          </p>
        </div>
      </main>
    </div>
  );
}
