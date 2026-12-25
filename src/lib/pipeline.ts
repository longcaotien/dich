/** Điều phối toàn bộ: phân tích → dịch → xoá chữ gốc → kiểm tra → dàn chữ → lưu. */
import {
  concatTransformationMatrix,
  PDFDocument,
  PDFPage,
  popGraphicsState,
  pushGraphicsState,
  rgb,
} from "@cantoo/pdf-lib";
import { analyzePage, Block, detectStyle, FontStyle, RawItem } from "./analyze";
import { FontBook, FontFetcher } from "./fonts";
import { fromFrame, Rect, rectToFrame, toFrame } from "./geometry";
import { layoutBlock, originalRect, Placement, Surroundings } from "./layout";
import { processPage, PageGraphics, RemovalTest } from "./pdfContent";
import type { TranslateItem, Translator, TranslateOptions } from "./translate";

export interface PipelineInput {
  bytes: Uint8Array;
  pages: number[] | null; // chỉ số từ 0; null = tất cả
  password?: string;
  script: "latin" | "sc" | "jp" | "kr" | "thai";
  translate: Translator;
  options: Pick<TranslateOptions, "sourceLang" | "targetLang" | "glossary" | "signal">;
  /** thư viện pdf.js (bản trình duyệt hoặc bản Node để kiểm thử) */
  pdfjs: any;
  pdfjsParams?: Record<string, unknown>;
  createCanvas: (w: number, h: number) => any;
  fetchFont: FontFetcher;
  onProgress: (percent: number, message: string) => void;
}

export interface Report {
  pages: number;
  blocks: number;
  translated: number;
  formFields: number;
  images: number;
  shrunk: number;
  warnings: string[];
}

type RGB = [number, number, number];

interface PageData {
  index: number;
  blocks: Block[];
  kept: { angle: number; rect: Rect }[];
  graphics: PageGraphics;
  widgets: Rect[];
  view: Rect;
  colors: Map<number, { fg: RGB; bg: RGB }>;
}

/* ---------- Lấy màu chữ và màu nền từ ảnh render ---------- */

function sampleColors(ctx: any, viewport: any, block: Block): { fg: RGB; bg: RGB } {
  const hist = new Map<number, { n: number; r: number; g: number; b: number }>();
  const pixels: RGB[] = [];
  for (const line of block.lines.slice(0, 6)) {
    const pts = [
      [line.u0, line.v - line.size * 0.25],
      [line.u1, line.v - line.size * 0.25],
      [line.u1, line.v + line.size * 0.85],
      [line.u0, line.v + line.size * 0.85],
    ].map(([u, v]) => viewport.convertToViewportPoint(...fromFrame(block.angle, u, v)));
    const x = Math.max(0, Math.floor(Math.min(...pts.map((p: number[]) => p[0]))));
    const y = Math.max(0, Math.floor(Math.min(...pts.map((p: number[]) => p[1]))));
    const w = Math.min(ctx.canvas.width - x, Math.ceil(Math.max(...pts.map((p: number[]) => p[0]))) - x);
    const h = Math.min(ctx.canvas.height - y, Math.ceil(Math.max(...pts.map((p: number[]) => p[1]))) - y);
    if (w < 1 || h < 1) continue;
    const data = ctx.getImageData(x, y, w, h).data;
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const e = hist.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
      e.n++;
      e.r += r;
      e.g += g;
      e.b += b;
      hist.set(key, e);
      pixels.push([r, g, b]);
    }
  }
  if (!pixels.length) return { fg: [0, 0, 0], bg: [255, 255, 255] };
  const top = [...hist.values()].sort((a, b) => b.n - a.n)[0];
  const bg: RGB = [top.r / top.n, top.g / top.n, top.b / top.n];
  const dist = (p: RGB) => Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]);
  let max = 0;
  for (const p of pixels) max = Math.max(max, dist(p));
  const lum = bg[0] * 0.3 + bg[1] * 0.59 + bg[2] * 0.11;
  if (max < 40) return { bg, fg: lum > 128 ? [0, 0, 0] : [255, 255, 255] };
  const strong = pixels.filter((p) => dist(p) > max * 0.75);
  const fg = [0, 1, 2].map((c) => strong.reduce((s, p) => s + p[c], 0) / strong.length) as RGB;
  return { fg, bg };
}

const color = (c: RGB) => rgb(c[0] / 255, c[1] / 255, c[2] / 255);

const abortCheck = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new DOMException("Đã huỷ", "AbortError");
};

/** Chờ một bước của pdf.js; quá thời gian thì báo lỗi để bỏ qua trang thay vì treo cả job. */
const STEP_MS = 60_000;
function within<T>(p: Promise<T>, what: string): Promise<T> {
  p.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} quá lâu`)), STEP_MS);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export async function translatePdf(input: PipelineInput): Promise<{ bytes: Uint8Array; report: Report }> {
  const { pdfjs, onProgress } = input;
  const signal = input.options.signal;
  const warnings: string[] = [];
  const warn = (m: string) => {
    if (!warnings.includes(m)) warnings.push(m);
  };

  onProgress(2, "Đang mở tệp PDF…");
  const open = (bytes: Uint8Array) =>
    pdfjs.getDocument({ data: bytes.slice(), password: input.password, ...input.pdfjsParams }).promise;
  const source = await open(input.bytes);
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(input.bytes.slice(), { password: input.password ?? "", updateMetadata: false });
  } catch (e) {
    throw new Error(`Không thể đọc cấu trúc PDF (có thể do mã hoá): ${(e as Error).message}`);
  }
  const libPages = doc.getPages();
  const targets = (input.pages ?? libPages.map((_, i) => i)).filter((i) => i >= 0 && i < libPages.length);

  /* ===== 1. Phân tích ===== */
  const data: PageData[] = [];
  let nextId = 0;
  let formFields = 0;
  let images = 0;

  for (const [k, index] of targets.entries()) {
    abortCheck(signal);
    onProgress(4 + (k / targets.length) * 26, `Đang phân tích trang ${index + 1}…`);
    const pageNo = index + 1;
    let page: any = null;
    let canvas: any = null;
    try {
      page = await within(source.getPage(pageNo), `Mở trang ${pageNo}`);
      const base = page.getViewport({ scale: 1 });
      // Chỉ cần màu nền/chữ để so sánh: độ phân giải thấp là đủ và nhanh hơn nhiều.
      const scale = Math.min(1.5, Math.sqrt(1_500_000 / (base.width * base.height)));
      const viewport = page.getViewport({ scale });
      canvas = input.createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const task = page.render({ canvasContext: ctx, viewport, annotationMode: 0, intent: "print" });
      try {
        await within(task.promise, `Vẽ trang ${pageNo}`);
      } catch (e) {
        task.cancel();
        throw e;
      }

      const content: any = await within(page.getTextContent(), `Đọc chữ trang ${pageNo}`);
      const styles = new Map<string, FontStyle>();
      const styleOf = (name: string) => {
        let s = styles.get(name);
        if (!s) {
          let real = "";
          try {
            real = page.commonObjs.get(name)?.name ?? "";
          } catch {
            /* font chưa sẵn sàng */
          }
          s = detectStyle(real, content.styles[name]?.fontFamily ?? "");
          styles.set(name, s);
        }
        return s;
      };

      let graphics: PageGraphics = { rules: [], boxes: [], images: [] };
      try {
        graphics = processPage(doc, libPages[index], null).graphics;
      } catch (e) {
        warn(`Trang ${pageNo}: không phân tích được đồ hoạ (${(e as Error).message}).`);
      }
      const annotations: any[] = await within(page.getAnnotations(), `Đọc chú thích trang ${pageNo}`);
      const widgets: Rect[] = annotations
        .filter((a: any) => a.subtype === "Widget" || a.subtype === "FreeText" || a.subtype === "Stamp")
        .map((a: any) => ({
          x0: Math.min(a.rect[0], a.rect[2]),
          y0: Math.min(a.rect[1], a.rect[3]),
          x1: Math.max(a.rect[0], a.rect[2]),
          y1: Math.max(a.rect[1], a.rect[3]),
        }));
      formFields += annotations.filter((a: any) => a.subtype === "Widget").length;
      images += graphics.images.length;

      const items = (content.items as any[]).filter((i) => typeof i.str === "string") as RawItem[];
      const { blocks, kept } = analyzePage(index, items, styleOf, graphics.rules.concat(graphics.boxes.flatMap(sides)), nextId);
      nextId += blocks.length;

      if (!items.some((i) => i.str.trim()))
        warn(`Trang ${pageNo} không có lớp chữ (có thể là ảnh quét) – giữ nguyên, cần OCR trước khi dịch.`);

      const colors = new Map(blocks.map((b) => [b.id, sampleColors(ctx, viewport, b)]));
      const [vx0, vy0, vx1, vy1] = page.view;
      data.push({ index, blocks, kept, graphics, widgets, view: { x0: vx0, y0: vy0, x1: vx1, y1: vy1 }, colors });
    } catch (e) {
      if ((e as Error).name === "AbortError" || signal?.aborted) throw e;
      // Một trang lỗi/treo: bỏ qua trang đó (giữ nguyên bản gốc) thay vì làm hỏng cả tài liệu.
      warn(`Trang ${pageNo} bị bỏ qua vì lỗi khi phân tích (${(e as Error).message}).`);
    } finally {
      if (canvas) canvas.width = canvas.height = 1;
      page?.cleanup?.();
    }
  }

  /* ===== 2. Dịch ===== */
  const allBlocks = data.flatMap((d) => d.blocks);
  onProgress(32, `Đang dịch ${allBlocks.length} đoạn văn bản…`);
  const translations = await input.translate(
    allBlocks.map((b) => ({ id: b.id, text: b.text })),
    {
      ...input.options,
      onWarning: warn,
      onProgress: (d, t) => onProgress(32 + (d / t) * 40, `Đang dịch… ${d}/${t} đoạn`),
    }
  );
  abortCheck(signal);

  const changed = (b: Block) => {
    const t = translations.get(b.id);
    return t !== undefined && t.replace(/\s/g, "") !== b.text.replace(/\s/g, "");
  };

  /* ===== 3. Xoá chữ gốc trong content stream ===== */
  onProgress(73, "Đang xoá chữ gốc (giữ nguyên ảnh, nền, form)…");
  const covers = new Set<number>();
  for (const d of data) {
    const regions = d.blocks.filter(changed).flatMap((b) =>
      b.lines.map((l) => ({
        id: b.id,
        angle: b.angle,
        u0: l.u0 - Math.min(1, b.size * 0.1),
        u1: l.u1 + Math.min(1, b.size * 0.1),
        v0: l.vMin - b.size * 0.3,
        v1: l.vMax + b.size * 0.35,
      }))
    );
    if (!regions.length) continue;
    const test: RemovalTest = (x, y) => {
      for (const r of regions) {
        const [u, v] = toFrame(r.angle, x, y);
        if (u >= r.u0 && u <= r.u1 && v >= r.v0 && v <= r.v1) return r.id;
      }
      return -1;
    };
    try {
      const { stats } = processPage(doc, libPages[d.index], test);
      for (const b of d.blocks.filter(changed)) {
        const removed = stats.removed.get(b.id) ?? 0;
        // Không xoá được, hoặc là lớp chữ OCR vô hình trên ảnh quét → cần phủ nền
        if (!removed || (stats.invisible.get(b.id) ?? 0) > removed / 2) covers.add(b.id);
      }
    } catch (e) {
      d.blocks.filter(changed).forEach((b) => covers.add(b.id));
      warn(`Trang ${d.index + 1}: không chỉnh được nội dung, dùng phương án phủ nền (${(e as Error).message}).`);
    }
  }

  /* Kiểm tra lại: còn sót chữ gốc nào trong vùng đã dịch không? */
  onProgress(78, "Đang kiểm tra chữ còn sót…");
  const check = await open(await doc.save({ updateFieldAppearances: false }));
  for (const d of data) {
    const page = await check.getPage(d.index + 1);
    const content = await page.getTextContent();
    for (const it of content.items as any[]) {
      if (!it.str?.trim()) continue;
      const [a, b, , , e, f] = it.transform;
      const len = Math.hypot(a, b) || 1;
      const mx = e + ((a / len) * it.width) / 2;
      const my = f + ((b / len) * it.width) / 2;
      for (const block of d.blocks.filter(changed)) {
        const [u, v] = toFrame(block.angle, mx, my);
        if (
          block.lines.some(
            (l) => u > l.u0 + 1 && u < l.u1 - 1 && v > l.vMin - block.size * 0.2 && v < l.vMax + block.size * 0.2
          )
        )
          covers.add(block.id);
      }
    }
  }
  await check.destroy();

  /* ===== 4. Dàn chữ và vẽ ===== */
  const book = new FontBook(doc, input.fetchFont, input.script);
  const tall = input.script !== "latin" || /Việt|Vietnam/i.test(input.options.targetLang);

  for (const d of data) for (const b of d.blocks.filter(changed)) await book.prepare(translations.get(b.id)! + b.prefix + (b.leader ?? "") + " .?•", b);

  const plan = (d: PageData) => {
    const placements = new Map<number, Placement>();
    const placed: { angle: number; rect: Rect }[] = [];
    for (const block of d.blocks) {
      if (!changed(block)) continue;
      const a = block.angle;
      const page = rectToFrame(a, d.view);
      const same = d.blocks.filter((o) => o.angle === a);
      const left = Math.min(...same.map((o) => o.x0));
      const right = Math.max(...same.map((o) => o.x1));
      const margin = Math.max(10, Math.min(left - page.x0, 72));
      const reframe = (angle: number, r: Rect) => (angle === a ? r : rectToFrame(a, unframe(angle, r)));
      const env: Surroundings = {
        page,
        margin: { left: Math.min(page.x0 + margin, left), right: Math.max(page.x1 - margin, right) },
        obstacles: [
          ...d.blocks.filter((o) => o !== block && !placements.has(o.id)).map((o) => reframe(o.angle, originalRect(o))),
          ...placed.map((p) => reframe(p.angle, p.rect)),
          ...d.kept.map((k) => reframe(k.angle, k.rect)),
          ...[...d.widgets, ...d.graphics.images, ...d.graphics.rules].map((r) => rectToFrame(a, r)),
        ],
        containers: d.graphics.boxes.map((r) => rectToFrame(a, r)),
      };
      let text = translations.get(block.id)!;
      if (block.leader !== null) text = withLeader(block, text, (t) => book.width(t, block, block.size));
      const placement = layoutBlock(block, text, (t, s) => book.width(t, block, s), env, tall);
      placements.set(block.id, placement);
      placed.push({ angle: a, rect: placement.rect });
    }
    return placements;
  };

  onProgress(80, "Đang dàn trang bản dịch…");
  let plans = data.map(plan);

  // Đoạn nào phải thu nhỏ quá nhiều → xin bản dịch ngắn gọn hơn
  const tight: TranslateItem[] = [];
  data.forEach((d, i) => {
    for (const b of d.blocks) {
      const p = plans[i].get(b.id);
      if (p && p.ratio < 0.75) {
        const t = translations.get(b.id)!;
        tight.push({ id: b.id, text: b.text, max: Math.max(2, Math.floor(t.length * Math.max(0.55, p.ratio))) });
      }
    }
  });
  if (tight.length) {
    onProgress(84, `Đang rút gọn ${tight.length} đoạn quá dài…`);
    try {
      const shorter = await input.translate(tight, { ...input.options, onWarning: warn });
      for (const it of tight) {
        const s = shorter.get(it.id);
        const old = translations.get(it.id)!;
        if (s && s.length < old.length) {
          translations.set(it.id, s);
          await book.prepare(s, allBlocks.find((b) => b.id === it.id)!);
        }
      }
      plans = data.map(plan);
    } catch (e) {
      if (signal?.aborted) throw e;
      warn("Không rút gọn được một số đoạn; chúng được thu nhỏ cỡ chữ để không tràn.");
    }
  }

  let translated = 0;
  let shrunk = 0;
  for (const [i, d] of data.entries()) {
    abortCheck(signal);
    onProgress(86 + (i / data.length) * 10, `Đang ghi trang ${d.index + 1}…`);
    const page = libPages[d.index];
    // Phủ nền trước, vẽ chữ sau để không che mất chữ mới
    for (const b of d.blocks) if (plans[i].has(b.id) && covers.has(b.id)) cover(page, b, d.colors.get(b.id)!.bg);
    for (const b of d.blocks) {
      const p = plans[i].get(b.id);
      if (!p) continue;
      draw(page, book, b, p, d.colors.get(b.id)!.fg);
      translated++;
      if (p.size < b.size * 0.75) shrunk++;
    }
  }

  onProgress(97, "Đang lưu tệp PDF…");
  const bytes = await doc.save({ updateFieldAppearances: false });
  await source.destroy();
  onProgress(100, "Hoàn tất");
  return {
    bytes,
    report: { pages: targets.length, blocks: allBlocks.length, translated, formFields, images, shrunk, warnings },
  };
}

/** Dựng lại dòng mục lục: tiêu đề + chấm dẫn vừa đủ + số trang, đúng độ rộng gốc. */
function withLeader(block: Block, title: string, measure: (t: string) => number): string {
  const head = `${title.replace(/[\s.…·]+$/, "")} `;
  const tail = block.leader ? ` ${block.leader}` : "";
  const room = block.x1 - block.x0 - measure(head + tail) - (block.prefix ? measure(block.prefix) : 0);
  return head + ".".repeat(Math.max(3, Math.floor(room / measure(".")))) + tail;
}

/** Cạnh đứng của các khung (ô bảng vẽ bằng hình chữ nhật) dùng để tách cột. */
function sides(r: Rect): Rect[] {
  return [
    { x0: r.x0, x1: r.x0 + 0.5, y0: r.y0, y1: r.y1 },
    { x0: r.x1 - 0.5, x1: r.x1, y0: r.y0, y1: r.y1 },
  ];
}

function unframe(angle: number, r: Rect): Rect {
  const pts = [
    fromFrame(angle, r.x0, r.y0),
    fromFrame(angle, r.x1, r.y0),
    fromFrame(angle, r.x1, r.y1),
    fromFrame(angle, r.x0, r.y1),
  ];
  return {
    x0: Math.min(...pts.map((p) => p[0])),
    x1: Math.max(...pts.map((p) => p[0])),
    y0: Math.min(...pts.map((p) => p[1])),
    y1: Math.max(...pts.map((p) => p[1])),
  };
}

function matrixFor(angle: number, u: number, v: number, sx: number) {
  const [x, y] = fromFrame(angle, u, v);
  const a = (angle * Math.PI) / 180;
  return concatTransformationMatrix(Math.cos(a) * sx, Math.sin(a) * sx, -Math.sin(a), Math.cos(a), x, y);
}

function cover(page: PDFPage, block: Block, bg: RGB) {
  for (const l of block.lines) {
    page.pushOperators(pushGraphicsState(), matrixFor(block.angle, l.u0 - 0.5, l.vMin - block.size * 0.25, 1));
    page.drawRectangle({
      x: 0,
      y: 0,
      width: l.u1 - l.u0 + 1,
      height: l.vMax - l.vMin + block.size * 1.2,
      color: color(bg),
      borderWidth: 0,
    });
    page.pushOperators(popGraphicsState());
  }
}

function draw(page: PDFPage, book: FontBook, block: Block, p: Placement, fg: RGB) {
  for (const line of p.lines) {
    const pieces = line.gap ? line.text.split(" ") : [line.text];
    let u = line.u;
    for (const piece of pieces) {
      for (const run of book.runs(piece, block)) {
        page.pushOperators(pushGraphicsState(), matrixFor(block.angle, u, line.v, p.scaleX));
        page.drawText(run.text, { x: 0, y: 0, size: p.size, font: run.font, color: color(fg) });
        page.pushOperators(popGraphicsState());
        u += run.font.widthOfTextAtSize(run.text, p.size) * p.scaleX;
      }
      if (line.gap) u += book.width(" ", block, p.size) * p.scaleX + line.gap;
    }
  }
}
