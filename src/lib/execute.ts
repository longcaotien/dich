/**
 * Thực thi một phiên dịch — dùng chung cho Web Worker (chạy nền khi
 * chuyển tab/thu nhỏ) và dự phòng chạy trên luồng chính.
 */
import { browserFetcher } from "./fonts";
import { detectLanguage, prepareLocal, type LocalEngine } from "./local";
import { ALL_CODES, labelForCode } from "./langs";
import { pdfjs, PDFJS_PARAMS } from "./pdfjs";
import { translatePdf, type Report } from "./pipeline";
import { createTranslator, listModels } from "./translate";

export type Engine = LocalEngine | "api";

export interface JobConfig {
  bytes: Uint8Array;
  password?: string;
  engine: Engine;
  /** mã ngôn ngữ nguồn đã chọn; undefined = tự nhận diện */
  srcCode?: string;
  sourceLabel: string;
  targetCode: string;
  targetLabel: string;
  script: "latin" | "sc" | "jp" | "kr" | "thai";
  pages: number[] | null;
  glossary: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface JobOutcome {
  bytes: Uint8Array;
  report: Report;
  engineName: string;
}

const PREFERRED = [/^gpt-4\.1-mini/, /^gpt-4o-mini/, /gemini.*flash/i, /^gpt-5.*mini/, /deepseek.*(chat|v\d)/i, /claude.*haiku/i, /^gpt-/];

export function pickModel(models: string[]) {
  const usable = models.filter((m) => !/embed|image|tts|whisper|audio|realtime|video|moderation|rerank|dall|sora/i.test(m));
  for (const r of PREFERRED) {
    const m = usable.find((x) => r.test(x));
    if (m) return m;
  }
  return usable[0] ?? models[0] ?? "";
}

/** Chọn model API: dùng model đã nhập, hoặc liệt kê trên máy chủ rồi tự chọn. */
export async function resolveApiModel(baseUrl: string, apiKey: string, model: string): Promise<string> {
  const chosen = model.trim() || pickModel(await listModels(baseUrl, apiKey));
  if (!chosen) throw new Error("Vui lòng chọn model.");
  return chosen;
}

/** Đổi lỗi kỹ thuật (pdf.js, pdf-lib, mạng) thành thông báo tiếng Việt cho người dùng. */
export function friendlyError(e: unknown): Error {
  const err = e as Error;
  if (!err || err.name === "AbortError") return err;
  const name = err.name ?? "";
  const msg = err.message ?? "";
  if (name === "PasswordException" || /encrypted|password/i.test(msg)) {
    return new Error(
      /incorrect/i.test(msg) ? "Mật khẩu PDF không đúng." : "Tệp được bảo vệ – hãy nhập mật khẩu PDF."
    );
  }
  if (name === "InvalidPDFException" || /invalid pdf|bad xref|unexpected end of|not a pdf/i.test(msg))
    return new Error("Tệp PDF không hợp lệ hoặc bị hỏng.");
  if (name === "MissingPDFException") return new Error("Không đọc được dữ liệu PDF.");
  if (/failed to fetch|networkerror|load failed/i.test(msg))
    return new Error("Không kết nối được mạng hoặc máy chủ. Kiểm tra kết nối rồi thử lại.");
  return err;
}

export async function executeJob(
  cfg: JobConfig,
  createCanvas: (w: number, h: number) => any,
  onProgress: (percent: number, message: string) => void,
  signal: AbortSignal
): Promise<JobOutcome> {
  try {
    return await runJob(cfg, createCanvas, onProgress, signal);
  } catch (e) {
    throw friendlyError(e);
  }
}

async function runJob(
  cfg: JobConfig,
  createCanvas: (w: number, h: number) => any,
  onProgress: (percent: number, message: string) => void,
  signal: AbortSignal
): Promise<JobOutcome> {
  let lastPercent = 0;
  const progress = (percent: number, message: string) => {
    lastPercent = percent;
    onProgress(percent, message);
  };
  const status = (message: string) => onProgress(lastPercent, message);

  let translate;
  let engineName = "";
  let sourceLang = cfg.sourceLabel;
  if (cfg.engine === "api") {
    if (!cfg.apiKey.trim()) throw new Error("Vui lòng nhập API key.");
    const chosen = await resolveApiModel(cfg.baseUrl, cfg.apiKey, cfg.model);
    translate = createTranslator({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: chosen });
  } else {
    let src = cfg.srcCode;
    if (!src) {
      const doc = await pdfjs.getDocument({ data: cfg.bytes.slice(), password: cfg.password, ...PDFJS_PARAMS }).promise;
      try {
        let sample = "";
        for (let p = 1; p <= doc.numPages && sample.length < 2000; p++) {
          const content = await (await doc.getPage(p)).getTextContent();
          sample += content.items.map((i: any) => i.str ?? "").join(" ") + " ";
        }
        src = await detectLanguage(sample, ALL_CODES);
      } finally {
        await doc.destroy();
      }
      sourceLang = labelForCode(src);
    }
    const prepared = await prepareLocal(cfg.engine, src, cfg.targetCode, signal, status);
    translate = prepared.translate;
    engineName = prepared.name;
  }

  const { bytes, report } = await translatePdf({
    bytes: cfg.bytes,
    pages: cfg.pages,
    password: cfg.password,
    script: cfg.script,
    translate,
    options: { sourceLang, targetLang: cfg.targetLabel, glossary: cfg.glossary, signal },
    pdfjs,
    pdfjsParams: PDFJS_PARAMS,
    createCanvas,
    fetchFont: browserFetcher,
    onProgress: progress,
  });
  return { bytes, report, engineName };
}
