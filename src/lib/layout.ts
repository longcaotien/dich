/**
 * Dàn chữ bản dịch vào đúng vùng của đoạn gốc:
 *  1. xác định vùng trống an toàn (không đè chữ, ảnh, đường kẻ, ô form),
 *  2. ngắt dòng theo độ rộng đo bằng chính font sẽ vẽ,
 *  3. co giãn cỡ chữ / giãn dòng / nén ngang cho đến khi chắc chắn vừa khít.
 */
import type { Block } from "./analyze";
import type { Rect } from "./geometry";

export type Measure = (text: string, size: number) => number;

export interface PlacedLine {
  text: string;
  u: number;
  v: number;
  /** khoảng cách thêm giữa các từ (căn đều) */
  gap: number;
}

export interface Placement {
  size: number;
  scaleX: number;
  lines: PlacedLine[];
  rect: Rect;
  ratio: number;
}

const ASC = 0.8;
const DESC = 0.22;

const overlapX = (a: Rect, b: Rect) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
const overlapY = (a: Rect, b: Rect) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);

export function originalRect(b: Block): Rect {
  return {
    x0: b.x0,
    x1: b.x1,
    y1: b.lines[0].vMax + b.size * ASC,
    y0: b.lines[b.lines.length - 1].vMin - b.size * DESC,
  };
}

export interface Surroundings {
  page: Rect;
  /** lề nội dung thực tế của trang */
  margin: { left: number; right: number };
  obstacles: Rect[];
  containers: Rect[];
}

function freeArea(block: Block, env: Surroundings) {
  const o = originalRect(block);
  const s = block.size;
  const cx = (o.x0 + o.x1) / 2;
  const cy = (o.y0 + o.y1) / 2;

  let minX = env.margin.left;
  let maxX = env.margin.right;
  let minY = env.page.y0 + 10;

  // Khung/nền bao quanh: không được tràn ra ngoài
  for (const c of env.containers) {
    if (cx > c.x0 && cx < c.x1 && cy > c.y0 && cy < c.y1 && c.x1 - c.x0 >= (o.x1 - o.x0) * 0.9) {
      minX = Math.max(minX, c.x0 + 2);
      maxX = Math.min(maxX, c.x1 - 2);
      minY = Math.max(minY, c.y0 + 1);
    }
  }

  // Vật cản = mọi thứ không nằm đè lên vùng gốc
  const blockers = [...env.obstacles, ...env.containers].filter(
    (r) => !(overlapX(r, o) > 1 && overlapY(r, o) > s * 0.3)
  );

  let right = maxX;
  let left = minX;
  for (const r of blockers) {
    if (overlapY(r, o) <= s * 0.1) continue;
    if (r.x0 >= o.x1 - 1) right = Math.min(right, r.x0 - s * 0.3);
    if (r.x1 <= o.x0 + 1) left = Math.max(left, r.x1 + s * 0.3);
  }
  right = Math.max(right, o.x1);
  left = Math.min(left, o.x0);

  const single = block.lines.length === 1;
  let x0 = o.x0;
  let x1 = o.x1;
  if (block.align === "center") {
    const d = Math.max(0, Math.min(o.x0 - left, right - o.x1));
    x0 -= d;
    x1 += d;
  } else if (block.align === "right") {
    x0 = left;
  } else if (single) {
    x1 = right;
  } else {
    x1 = Math.min(right, o.x1 + s * 0.4);
  }

  // Khoảng trống phía dưới
  const span = { x0, x1, y0: 0, y1: 0 };
  let bottom = Math.min(minY, o.y0);
  for (const r of blockers) {
    if (overlapX(r, span) <= 0.5) continue;
    if (r.y1 <= o.y0 + s * 0.35 && r.y0 < o.y0) bottom = Math.max(bottom, Math.min(r.y1 + s * 0.4, o.y0));
  }
  bottom = Math.max(bottom, o.y0 - (o.y1 - o.y0) * 1.5 - s * 3);
  return { x0, x1, bottom, orig: o };
}

/* ---------- Ngắt dòng ---------- */

interface Token {
  text: string;
  space: boolean;
}

const NO_SPACE_SCRIPT = /[\u0E00-\u0E7F\u3040-\u30FF\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFF60]/;
const CLOSING = /^[、。，．：；！？）」』】》〉…ー.,:;!?)\]}%]+$/;

export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!NO_SPACE_SCRIPT.test(word)) {
      out.push({ text: word, space: true });
      continue;
    }
    const seg = new Intl.Segmenter(undefined, { granularity: "word" });
    let first = true;
    for (const { segment } of seg.segment(word)) {
      const pieces = /[\u3040-\u30FF\u3400-\u9FFF]/.test(segment) ? [...segment] : [segment];
      for (const p of pieces) {
        const last = out[out.length - 1];
        if (!first && CLOSING.test(p) && last) last.text += p;
        else out.push({ text: p, space: first });
        first = false;
      }
    }
  }
  return out;
}

function wrap(tokens: Token[], measure: Measure, size: number, widths: (line: number) => number): string[] | null {
  const lines: string[] = [];
  let cur = "";
  let curW = 0;
  const space = measure(" ", size);
  for (const t of tokens) {
    const w = measure(t.text, size);
    const joint = cur && t.space ? space : 0;
    if (cur && curW + joint + w <= widths(lines.length)) {
      cur += (t.space ? " " : "") + t.text;
      curW += joint + w;
      continue;
    }
    if (cur) lines.push(cur);
    if (w > widths(lines.length)) return null;
    cur = t.text;
    curW = w;
  }
  if (cur) lines.push(cur);
  return lines;
}

/** Phương án cuối: cắt cả từ quá dài theo ký tự (ví dụ URL). */
function splitLong(tokens: Token[], measure: Measure, size: number, width: number): Token[] {
  return tokens.flatMap((t) => {
    if (measure(t.text, size) <= width) return [t];
    const parts: Token[] = [];
    let cur = "";
    for (const ch of t.text) {
      if (cur && measure(cur + ch, size) > width) {
        parts.push({ text: cur, space: parts.length ? false : t.space });
        cur = ch;
      } else cur += ch;
    }
    if (cur) parts.push({ text: cur, space: parts.length ? false : t.space });
    return parts;
  });
}

export function layoutBlock(block: Block, text: string, measure: Measure, env: Surroundings, tallScript: boolean): Placement {
  const area = freeArea(block, env);
  const { x0, x1, orig } = area;
  const s0 = block.size;
  const n = block.lines.length;
  const firstV = block.lines[0].v;
  const width = Math.max(x1 - x0, s0);
  const indent = block.align === "left" ? block.indent : 0;
  const minLead = tallScript ? 1.18 : 1.1;
  const origLead = Math.max(Math.min(block.leading / s0, 2), 1);
  const leads = [...new Set([Math.max(origLead, n > 1 ? 1 : minLead), Math.min(Math.max(origLead, minLead), 1.2), Math.min(origLead, minLead)])];
  const tokens = tokenize(text);
  const hang = block.prefix ? block.hang || measure(block.prefix, s0) : 0;
  if (block.prefix && tokens.length) tokens[0] = { ...tokens[0], text: block.prefix + tokens[0].text };

  const attempt = (size: number, lead: number, sx: number, bottom: number, toks = tokens) => {
    const lines = wrap(toks, measure, size, (i) => width / sx - (i === 0 ? indent : hang / sx));
    if (!lines) return null;
    const lowest = firstV - (lines.length - 1) * size * lead - size * DESC;
    // Một dòng ở đúng đường gốc với cỡ ≤ gốc luôn hợp lệ theo chiều dọc
    if (lines.length > 1 && lowest < bottom - 0.6) return null;
    return { size, lead, sx, lines };
  };

  type Fit = NonNullable<ReturnType<typeof attempt>>;
  const search = (): Fit => {
    // Đoạn một dòng: ưu tiên giữ một dòng (nới sang phải) trước khi xuống dòng
    if (n === 1) {
      for (const k of [1, 0.95, 0.9, 0.85, 0.82]) {
        for (const sx of [1, 0.93, 0.88]) {
          const f = attempt(s0 * k, leads[0], sx, Infinity);
          if (f && f.lines.length === 1) return f;
        }
      }
    }
    for (const k of [1, 0.97, 0.94, 0.91, 0.88, 0.85, 0.82]) {
      for (const lead of leads) {
        for (const sx of [1, 0.95]) {
          const f = attempt(s0 * k, lead, sx, area.bottom);
          if (f) return f;
        }
      }
    }
    const lead = Math.min(...leads);
    for (const k of [0.78, 0.74, 0.7, 0.66, 0.62]) {
      for (const sx of [0.92, 0.86]) {
        const f = attempt(s0 * k, lead, sx, area.bottom);
        if (f) return f;
      }
    }
    // Tìm nhị phân cỡ chữ lớn nhất còn vừa – bảo đảm không bao giờ tràn
    let lo = 0.3;
    let hi = s0 * 0.62;
    let best: Fit | null = null;
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) / 2;
      const f = attempt(mid, 1.08, 0.85, area.bottom);
      if (f) {
        best = f;
        lo = mid;
      } else hi = mid;
    }
    return best ?? attempt(0.3, 1.08, 0.85, -Infinity, splitLong(tokens, measure, 0.3, width / 0.85))!;
  };

  const fit = search();
  const { size, lead, sx, lines } = fit;
  let widest = 0;
  let minU = Infinity;
  const placed: PlacedLine[] = lines.map((line, i) => {
    const ind = i === 0 ? indent : hang;
    const natural = measure(line, size) * sx;
    let u = x0 + ind;
    let gap = 0;
    if (block.align === "center") u = (x0 + x1 - natural) / 2;
    else if (block.align === "right") u = x1 - natural;
    else if (block.justify && i < lines.length - 1) {
      const spaces = line.split(" ").length - 1;
      const extra = spaces > 0 ? (orig.x1 - orig.x0 - ind - natural) / spaces : 0;
      if (extra > 0 && extra < size * 0.7) gap = extra;
    }
    const total = natural + gap * (line.split(" ").length - 1);
    widest = Math.max(widest, u + total);
    minU = Math.min(minU, u);
    return { text: line, u, v: firstV - i * size * lead, gap };
  });

  return {
    size,
    scaleX: sx,
    lines: placed,
    ratio: (size / s0) * Math.min(1, sx + 0.07),
    rect: {
      x0: minU,
      x1: widest,
      y1: firstV + size * ASC,
      y0: firstV - (lines.length - 1) * size * lead - size * DESC,
    },
  };
}
