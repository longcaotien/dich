/**
 * Thông dịch content stream:
 *  - tính vị trí từng glyph để xoá CHÍNH XÁC chữ cần dịch (không che bằng ô trắng),
 *  - thu thập đường kẻ, khung, ảnh để làm vật cản khi dàn chữ.
 */
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
} from "@cantoo/pdf-lib";
import { Encodings, Font as StandardFont, FontNames } from "@pdf-lib/standard-fonts";
import { apply, boundsOf, IDENTITY, Matrix, multiply, Rect } from "./geometry";
import { Operand, Operation, parseContent } from "./tokenizer";

export interface PageGraphics {
  /** Đường kẻ mảnh (ngang/dọc) */
  rules: Rect[];
  /** Khung / nền chữ nhật */
  boxes: Rect[];
  images: Rect[];
}

/** Trả về chỉ số khối chứa điểm, hoặc -1 nếu giữ nguyên glyph. */
export type RemovalTest = (x: number, y: number) => number;

export interface RewriteStats {
  removed: Map<number, number>;
  invisible: Map<number, number>;
}

interface FontInfo {
  twoByte: boolean;
  /** độ rộng theo đơn vị 1/1000 */
  width: (code: number) => number;
}

/* ---------- Đọc đối tượng PDF ---------- */

const look = (dict: PDFDict | undefined, key: string): any => dict?.lookup(PDFName.of(key));
const num = (o: any, d = 0): number => (o instanceof PDFNumber ? o.asNumber() : d);

function streamBytes(s: any): Uint8Array {
  if (s instanceof PDFRawStream) return decodePDFRawStream(s).decode();
  if (s && typeof s.getUnencodedContents === "function") return s.getUnencodedContents();
  if (s && typeof s.getContents === "function") return s.getContents();
  return new Uint8Array();
}

function loadFontInfo(font: PDFDict | undefined): FontInfo {
  if (!font) return { twoByte: false, width: () => 500 };
  const subtype = String(look(font, "Subtype"));

  if (subtype === "/Type0") {
    const desc = look(font, "DescendantFonts");
    const cid = desc instanceof PDFArray ? (desc.lookup(0) as PDFDict) : undefined;
    const dw = num(look(cid, "DW"), 1000);
    const map = new Map<number, number>();
    const w = look(cid, "W");
    if (w instanceof PDFArray) {
      let k = 0;
      while (k < w.size()) {
        const first = num(w.lookup(k));
        const next = w.lookup(k + 1);
        if (next instanceof PDFArray) {
          for (let j = 0; j < next.size(); j++) map.set(first + j, num(next.lookup(j)));
          k += 2;
        } else {
          const last = num(next);
          const value = num(w.lookup(k + 2));
          for (let c = first; c <= last && c - first < 70000; c++) map.set(c, value);
          k += 3;
        }
      }
    }
    return { twoByte: true, width: (c) => map.get(c) ?? dw };
  }

  const widths = look(font, "Widths");
  const first = num(look(font, "FirstChar"), 0);
  let scale = 1;
  if (subtype === "/Type3") {
    const fm = look(font, "FontMatrix");
    scale = (fm instanceof PDFArray ? num(fm.lookup(0), 0.001) : 0.001) * 1000;
  }
  const descriptor = look(font, "FontDescriptor") as PDFDict | undefined;
  const missing = num(look(descriptor, "MissingWidth"), 0);
  if (widths instanceof PDFArray) {
    const list: number[] = [];
    for (let j = 0; j < widths.size(); j++) list.push(num(widths.lookup(j)));
    return { twoByte: false, width: (c) => (list[c - first] ?? missing) * scale };
  }
  // Font chuẩn 14 không khai báo Widths: dùng số đo AFM chính xác
  return { twoByte: false, width: standardWidths(font) };
}

/** Bảng độ rộng của 14 font chuẩn PDF (theo đúng mã hoá và /Differences của font). */
function standardWidths(font: PDFDict): (code: number) => number {
  const base = String(look(font, "BaseFont") ?? "").slice(1).replace(/^[A-Z]{6}\+/, "");
  const bold = /Bold/i.test(base);
  const italic = /Italic|Oblique/i.test(base);
  let name: FontNames;
  if (/Courier/i.test(base)) return () => 600;
  if (/Times/i.test(base))
    name = bold ? (italic ? FontNames.TimesRomanBoldItalic : FontNames.TimesRomanBold) : italic ? FontNames.TimesRomanItalic : FontNames.TimesRoman;
  else if (/Symbol/i.test(base)) name = FontNames.Symbol;
  else if (/Dingbats/i.test(base)) name = FontNames.ZapfDingbats;
  else name = bold ? (italic ? FontNames.HelveticaBoldOblique : FontNames.HelveticaBold) : italic ? FontNames.HelveticaOblique : FontNames.Helvetica;

  const metrics = StandardFont.load(name);
  const encoding =
    name === FontNames.Symbol ? Encodings.Symbol : name === FontNames.ZapfDingbats ? Encodings.ZapfDingbats : Encodings.WinAnsi;
  const names = new Map<number, string>();
  for (const unicode of encoding.supportedCodePoints) {
    const g = encoding.encodeUnicodeCodePoint(unicode);
    names.set(g.code, g.name);
  }
  const enc = look(font, "Encoding");
  const diffs = enc instanceof PDFDict ? look(enc, "Differences") : undefined;
  if (diffs instanceof PDFArray) {
    let code = 0;
    for (let i = 0; i < diffs.size(); i++) {
      const item = diffs.lookup(i);
      if (item instanceof PDFNumber) code = item.asNumber();
      else names.set(code++, String(item).slice(1));
    }
  }
  return (code) => metrics.getWidthOfGlyph(names.get(code) ?? "space") ?? 500;
}

/* ---------- Trạng thái đồ hoạ ---------- */

interface GState {
  ctm: Matrix;
  tc: number;
  tw: number;
  th: number;
  tl: number;
  size: number;
  rise: number;
  render: number;
  font: FontInfo;
}

const hex = (b: Uint8Array) => {
  let s = "<";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s + ">";
};
const fmt = (v: number) => (Math.round(v * 1000) / 1000).toString();

interface Ctx {
  doc: PDFDocument;
  graphics: PageGraphics;
  test: RemovalTest | null;
  stats: RewriteStats;
  fonts: Map<PDFDict, FontInfo>;
  nameCounter: number;
}

interface ProcessResult {
  bytes: Uint8Array | null; // null = không thay đổi
  resources: PDFDict | null;
}

function processStream(ctx: Ctx, data: Uint8Array, resources: PDFDict | undefined, initial: GState, depth: number): ProcessResult {
  const ops = parseContent(data);
  const edits: { start: number; end: number; text: string }[] = [];
  let newResources: PDFDict | null = null;

  let gs: GState = { ...initial };
  const stack: GState[] = [];
  let tm: Matrix = IDENTITY;
  let tlm: Matrix = IDENTITY;

  const nums = (o: Operation) => o.args.map((a) => (a.t === "num" ? a.v : 0));
  const nextLine = (tx: number, ty: number) => {
    tlm = multiply([1, 0, 0, 1, tx, ty], tlm);
    tm = tlm;
  };

  // Đường dẫn vector đang dựng
  let segments: [number, number, number, number][] = [];
  let rects: Rect[] = [];
  let cur: [number, number] = [0, 0];
  let subStart: [number, number] = [0, 0];
  const pt = (x: number, y: number) => apply(gs.ctm, x, y);

  const addRect = (r: Rect) => {
    const w = r.x1 - r.x0;
    const h = r.y1 - r.y0;
    if (w < 2.5 && h < 2.5) return;
    if (w < 2.5 || h < 2.5) ctx.graphics.rules.push(r);
    else ctx.graphics.boxes.push(r);
  };

  /** Xử lý một lệnh hiển thị chữ; trả về mảng TJ mới nếu có glyph bị xoá. */
  const show = (items: Operand[]): string | null => {
    const out: string[] = [];
    let changed = false;
    const font = gs.font;
    for (const item of items) {
      if (item.t === "num") {
        out.push(fmt(item.v));
        tm = multiply([1, 0, 0, 1, (-item.v / 1000) * gs.size * gs.th, 0], tm);
        continue;
      }
      if (item.t !== "str") continue;
      const bytes = item.v;
      const step = font.twoByte ? 2 : 1;
      let keepFrom = 0;
      let pendingKern = 0;
      for (let p = 0; p < bytes.length; p += step) {
        const code = step === 2 ? (bytes[p] << 8) | (bytes[p + 1] ?? 0) : bytes[p];
        const w0 = font.width(code);
        const spacing = gs.tc + (step === 1 && code === 32 ? gs.tw : 0);
        const tx = ((w0 / 1000) * gs.size + spacing) * gs.th;
        let region = -1;
        if (ctx.test) {
          const trm = multiply(tm, gs.ctm);
          const glyphAdvance = (w0 / 1000) * gs.size * gs.th;
          const [mx, my] = apply(trm, glyphAdvance / 2, gs.rise);
          region = ctx.test(mx, my);
        }
        if (region >= 0 && gs.size !== 0) {
          if (p > keepFrom) {
            if (pendingKern) out.push(fmt(pendingKern));
            pendingKern = 0;
            out.push(hex(bytes.subarray(keepFrom, p)));
          }
          pendingKern += -(w0 + (spacing * 1000) / gs.size);
          keepFrom = p + step;
          changed = true;
          ctx.stats.removed.set(region, (ctx.stats.removed.get(region) ?? 0) + 1);
          if (gs.render === 3) ctx.stats.invisible.set(region, (ctx.stats.invisible.get(region) ?? 0) + 1);
        }
        tm = multiply([1, 0, 0, 1, tx, 0], tm);
      }
      // ghi nốt phần còn lại
      if (keepFrom < bytes.length) {
        if (pendingKern) out.push(fmt(pendingKern));
        pendingKern = 0;
        out.push(hex(bytes.subarray(keepFrom)));
      }
      if (pendingKern) out.push(fmt(pendingKern));
    }
    return changed ? `[${out.join(" ")}] TJ` : null;
  };

  for (const o of ops) {
    switch (o.op) {
      case "q":
        stack.push({ ...gs });
        break;
      case "Q":
        gs = stack.pop() ?? gs;
        break;
      case "cm":
        gs.ctm = multiply(nums(o) as Matrix, gs.ctm);
        break;
      case "BT":
        tm = tlm = IDENTITY;
        break;
      case "Tc":
        gs.tc = nums(o)[0];
        break;
      case "Tw":
        gs.tw = nums(o)[0];
        break;
      case "Tz":
        gs.th = nums(o)[0] / 100;
        break;
      case "TL":
        gs.tl = nums(o)[0];
        break;
      case "Ts":
        gs.rise = nums(o)[0];
        break;
      case "Tr":
        gs.render = nums(o)[0];
        break;
      case "Tf": {
        const name = o.args[0]?.t === "name" ? o.args[0].v : "";
        const fonts = look(resources, "Font") as PDFDict | undefined;
        const dict = look(fonts, name) as PDFDict | undefined;
        let info = dict && ctx.fonts.get(dict);
        if (!info) {
          info = loadFontInfo(dict);
          if (dict) ctx.fonts.set(dict, info);
        }
        gs.font = info;
        gs.size = o.args[1]?.t === "num" ? o.args[1].v : 0;
        break;
      }
      case "Td":
        nextLine(nums(o)[0], nums(o)[1]);
        break;
      case "TD":
        gs.tl = -nums(o)[1];
        nextLine(nums(o)[0], nums(o)[1]);
        break;
      case "Tm":
        tm = tlm = nums(o) as Matrix;
        break;
      case "T*":
        nextLine(0, -gs.tl);
        break;
      case "Tj": {
        const r = show(o.args);
        if (r) edits.push({ start: o.start, end: o.end, text: r });
        break;
      }
      case "TJ": {
        const a = o.args[0];
        const r = a?.t === "arr" ? show(a.v) : null;
        if (r) edits.push({ start: o.start, end: o.end, text: r });
        break;
      }
      case "'": {
        nextLine(0, -gs.tl);
        const r = show(o.args);
        if (r) edits.push({ start: o.start, end: o.end, text: `T* ${r}` });
        break;
      }
      case '"': {
        const [aw, ac] = nums(o);
        gs.tw = aw;
        gs.tc = ac;
        nextLine(0, -gs.tl);
        const r = show(o.args.slice(2));
        if (r) edits.push({ start: o.start, end: o.end, text: `${fmt(aw)} Tw ${fmt(ac)} Tc T* ${r}` });
        break;
      }
      case "m": {
        const [x, y] = nums(o);
        cur = subStart = pt(x, y);
        break;
      }
      case "l": {
        const [x, y] = nums(o);
        const p = pt(x, y);
        segments.push([cur[0], cur[1], p[0], p[1]]);
        cur = p;
        break;
      }
      case "c":
      case "v":
      case "y": {
        const v = nums(o);
        cur = pt(v[v.length - 2], v[v.length - 1]);
        break;
      }
      case "h":
        segments.push([cur[0], cur[1], subStart[0], subStart[1]]);
        cur = subStart;
        break;
      case "re": {
        const [x, y, w, h] = nums(o);
        rects.push(boundsOf([pt(x, y), pt(x + w, y), pt(x + w, y + h), pt(x, y + h)]));
        break;
      }
      case "S":
      case "s":
      case "f":
      case "F":
      case "f*":
      case "B":
      case "B*":
      case "b":
      case "b*": {
        rects.forEach(addRect);
        for (const [x0, y0, x1, y1] of segments) {
          const horizontal = Math.abs(y1 - y0) < 1 && Math.abs(x1 - x0) > 6;
          const vertical = Math.abs(x1 - x0) < 1 && Math.abs(y1 - y0) > 6;
          if (horizontal || vertical) ctx.graphics.rules.push(boundsOf([[x0, y0], [x1, y1]]));
        }
        segments = [];
        rects = [];
        break;
      }
      case "n":
        segments = [];
        rects = [];
        break;
      case "BI": {
        ctx.graphics.images.push(boundsOf([pt(0, 0), pt(1, 0), pt(1, 1), pt(0, 1)]));
        break;
      }
      case "Do": {
        const name = o.args[0]?.t === "name" ? o.args[0].v : "";
        const xobjects = look(resources, "XObject") as PDFDict | undefined;
        const x = look(xobjects, name);
        if (!(x instanceof PDFStream)) break;
        const dict = x.dict;
        const subtype = String(look(dict, "Subtype"));
        if (subtype === "/Image") {
          ctx.graphics.images.push(boundsOf([pt(0, 0), pt(1, 0), pt(1, 1), pt(0, 1)]));
        } else if (subtype === "/Form" && depth < 8) {
          const mat = look(dict, "Matrix");
          const m: Matrix =
            mat instanceof PDFArray ? ([0, 1, 2, 3, 4, 5].map((k) => num(mat.lookup(k))) as Matrix) : IDENTITY;
          const own = look(dict, "Resources") as PDFDict | undefined;
          const inner = processStream(ctx, streamBytes(x), own ?? resources, { ...gs, ctm: multiply(m, gs.ctm) }, depth + 1);
          if (inner.bytes) {
            // Tạo bản sao XObject để không ảnh hưởng những nơi khác dùng chung
            const entries: Record<string, any> = {};
            for (const [k, v] of dict.entries()) {
              const key = k.asString().slice(1);
              if (!["Filter", "Length", "DecodeParms"].includes(key)) entries[key] = v;
            }
            if (inner.resources) entries.Resources = inner.resources;
            const ref: PDFRef = ctx.doc.context.register(ctx.doc.context.flateStream(inner.bytes, entries));
            const newName = `TrX${++ctx.nameCounter}`;
            if (!newResources) {
              newResources = resources ? resources.clone(ctx.doc.context) : ctx.doc.context.obj({});
              const xo = look(newResources, "XObject") as PDFDict | undefined;
              newResources.set(PDFName.of("XObject"), xo ? xo.clone(ctx.doc.context) : ctx.doc.context.obj({}));
            }
            (look(newResources, "XObject") as PDFDict).set(PDFName.of(newName), ref);
            edits.push({ start: o.start, end: o.end, text: `/${newName} Do` });
          }
        }
        break;
      }
    }
  }

  if (!edits.length) return { bytes: null, resources: null };

  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  let last = 0;
  for (const e of edits) {
    parts.push(data.subarray(last, e.start), enc.encode(" " + e.text + " "));
    last = e.end;
  }
  parts.push(data.subarray(last));
  return { bytes: concat(parts), resources: newResources };
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function pageBytes(page: PDFPage): Uint8Array {
  const contents = page.node.Contents() as any;
  if (!contents) return new Uint8Array();
  if (contents instanceof PDFArray) {
    const parts: Uint8Array[] = [];
    for (let i = 0; i < contents.size(); i++) parts.push(streamBytes(contents.lookup(i)), new Uint8Array([10]));
    return concat(parts);
  }
  return streamBytes(contents);
}

/**
 * Duyệt nội dung trang. Nếu có `test`, ghi lại content mới (đã xoá glyph cần dịch),
 * bọc q/Q cân bằng để chữ mới vẽ sau đó không bị ảnh hưởng trạng thái đồ hoạ cũ.
 */
export function processPage(doc: PDFDocument, page: PDFPage, test: RemovalTest | null) {
  const ctx: Ctx = {
    doc,
    graphics: { rules: [], boxes: [], images: [] },
    test,
    stats: { removed: new Map(), invisible: new Map() },
    fonts: new Map(),
    nameCounter: 0,
  };
  const data = pageBytes(page);
  const resources = page.node.Resources();
  const initial: GState = {
    ctm: IDENTITY,
    tc: 0,
    tw: 0,
    th: 1,
    tl: 0,
    size: 0,
    rise: 0,
    render: 0,
    font: { twoByte: false, width: () => 500 },
  };
  const result = processStream(ctx, data, resources, initial, 0);

  if (test) {
    const body = result.bytes ?? data;
    // Cân bằng q/Q của nội dung gốc
    let depth = 0;
    let extraOpen = 0;
    for (const o of parseContent(body)) {
      if (o.op === "q") depth++;
      else if (o.op === "Q") {
        if (depth === 0) extraOpen++;
        else depth--;
      }
    }
    const enc = new TextEncoder();
    const wrapped = concat([enc.encode("q\n".repeat(extraOpen + 1)), body, enc.encode("\n" + "Q\n".repeat(depth + 1))]);
    const ref = doc.context.register(doc.context.flateStream(wrapped));
    page.node.set(PDFName.of("Contents"), doc.context.obj([ref]));
    if (result.resources) page.node.set(PDFName.of("Resources"), result.resources);
  }

  return { graphics: ctx.graphics, stats: ctx.stats };
}
