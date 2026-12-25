/** Gom các mảnh chữ của pdf.js thành dòng → ô/cột → đoạn văn. */
import { Rect, rectToFrame, toFrame } from "./geometry";

export interface RawItem {
  str: string;
  transform: number[];
  width: number;
  fontName: string;
}

export interface FontStyle {
  bold: boolean;
  italic: boolean;
  family: "sans" | "serif" | "mono";
}

interface Item extends FontStyle {
  str: string;
  u: number;
  v: number;
  w: number;
  size: number;
  angle: number;
}

export interface Line {
  u0: number;
  u1: number;
  v: number;
  vMin: number;
  vMax: number;
  size: number;
}

export type Align = "left" | "center" | "right";

export interface Block extends FontStyle {
  id: number;
  page: number;
  angle: number;
  lines: Line[];
  text: string;
  x0: number;
  x1: number;
  size: number;
  leading: number;
  align: Align;
  justify: boolean;
  indent: number;
  /** Ký hiệu đầu dòng nằm chung mảnh chữ: giữ lại và vẽ lại, không gửi đi dịch */
  prefix: string;
  /** Thụt treo cho các dòng sau của mục gạch đầu dòng */
  hang: number;
  /** Phần đuôi sau chấm dẫn (số trang) của dòng mục lục; null nếu không phải */
  leader: string | null;
}

interface Segment extends FontStyle {
  angle: number;
  u0: number;
  u1: number;
  v: number;
  vMin: number;
  vMax: number;
  size: number;
  text: string;
  bullet: boolean;
}

export interface Analysis {
  blocks: Block[];
  /** Chữ giữ nguyên (số, ký hiệu…) – vật cản khi dàn chữ */
  kept: { angle: number; rect: Rect }[];
}

export function detectStyle(realName: string, fallbackFamily: string): FontStyle {
  const n = realName.replace(/^[A-Z]{6}\+/, "");
  const bold = /bold|black|heavy|semibold|demi|CMBX|CMSSBX|-Bd\b|,B\b/i.test(n);
  const italic = /italic|oblique|CMTI|CMSL|-It\b|,I\b/i.test(n);
  let family: FontStyle["family"] = "sans";
  if (/courier|mono|consol|CMTT|menlo/i.test(n) || fallbackFamily === "monospace") family = "mono";
  else if (
    (/times|serif|georgia|cambria|roman|minion|garamond|book|CMR|CMBX|CMTI|palatino|charter/i.test(n) &&
      !/sans/i.test(n)) ||
    (fallbackFamily === "serif" && !/sans|arial|helvetica|calibri/i.test(n))
  )
    family = "serif";
  return { bold, italic, family };
}

const BULLET = /^([•●○▪▫◦‣∙·■□◆◇▶►▸➢➤✓✔✗❖*\-–—]|[\uE000-\uF8FF]|\(?\d{1,3}[.)]|\(?[a-zA-Z]\)|[ivxIVX]{1,4}[.)])$/;
const DOTS = /^[\s.·…_]{4,}$/;
const CJK = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

/** Có cần dịch đoạn này không? */
export function isTranslatable(text: string): boolean {
  const t = text.trim();
  const letters = t.match(/\p{L}/gu)?.length ?? 0;
  if (letters === 0) return false;
  if (letters < 2 && !CJK.test(t)) return false;
  if (/^(https?:\/\/|www\.)\S+$/i.test(t)) return false;
  if (/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(t)) return false;
  // Công thức toán: nhiều ký hiệu, hầu như không có từ
  const math = t.match(/[=+×÷∑∫√≤≥≈≠∞∂∇∈∉⊂⊆∪∩→←↔⇒⇔±µ^{}\\|<>]|[\u0370-\u03FF]|[\u{1D400}-\u{1D7FF}]/gu)?.length ?? 0;
  const words = t.match(/\p{L}{3,}/gu)?.length ?? 0;
  if (math > 0 && words === 0) return false;
  if (math / t.length > 0.25) return false;
  return true;
}

function joinItems(items: { str: string; u: number; w: number; size: number }[], spaced: boolean[]): string {
  let out = "";
  items.forEach((it, i) => {
    if (i > 0) {
      const prev = items[i - 1];
      const gap = it.u - (prev.u + prev.w);
      if ((spaced[i] || gap > it.size * 0.16) && !out.endsWith(" ") && !it.str.startsWith(" ")) out += " ";
    }
    out += it.str;
  });
  return out.replace(/\s+/g, " ").trim().normalize("NFC");
}

export function analyzePage(
  page: number,
  raw: RawItem[],
  styleOf: (fontName: string) => FontStyle,
  rules: Rect[],
  firstId: number
): Analysis {
  const items: Item[] = [];
  const spaces: { u: number; v: number; angle: number }[] = [];
  const seen = new Set<string>();

  for (const r of raw) {
    const [a, b, c, d, e, f] = r.transform;
    const size = Math.hypot(c, d) || Math.hypot(a, b);
    let angle = Math.round((Math.atan2(b, a) * 180) / Math.PI);
    if (angle === -180) angle = 180;
    const [u, v] = toFrame(angle, e, f);
    if (!r.str.trim()) {
      if (r.str) spaces.push({ u, v, angle });
      continue;
    }
    if (size < 1) continue;
    // Loại bản sao chữ (giả in đậm bằng cách vẽ hai lần)
    const key = `${r.str}|${angle}|${Math.round(u / 1.5)}|${Math.round(v / 1.5)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ str: r.str, u, v, w: r.width, size, angle, ...styleOf(r.fontName) });
  }

  const segments: Segment[] = [];
  const kept: Analysis["kept"] = [];
  const keep = (it: { u: number; w: number; v: number; size: number; angle: number }) =>
    kept.push({ angle: it.angle, rect: { x0: it.u, x1: it.u + it.w, y0: it.v - it.size * 0.22, y1: it.v + it.size * 0.8 } });

  const angles = [...new Set(items.map((i) => i.angle))];
  for (const angle of angles) {
    const group = items.filter((i) => i.angle === angle).sort((a, b) => b.size - a.size || b.v - a.v);
    const frameRules = rules.map((r) => rectToFrame(angle, r));
    const vRules = frameRules.filter((r) => r.x1 - r.x0 < 2.5);

    // 1. Gom thành hàng (chữ lớn làm mốc để chỉ số trên/dưới nhập vào đúng hàng)
    const rows: { v: number; size: number; items: Item[] }[] = [];
    for (const it of group) {
      const row = rows.find((r) => {
        const dv = Math.abs(r.v - it.v);
        const small = it.size < r.size * 0.8;
        if (dv > r.size * (small ? 0.55 : 0.3)) return false;
        return !small || r.items.some((o) => Math.abs(it.u - (o.u + o.w)) < r.size || Math.abs(o.u - (it.u + it.w)) < r.size);
      });
      if (row) row.items.push(it);
      else rows.push({ v: it.v, size: it.size, items: [it] });
    }

    // 2. Cắt hàng thành đoạn theo khoảng trống lớn / đường kẻ dọc / chấm dẫn
    for (const row of rows) {
      row.items.sort((a, b) => a.u - b.u);
      let cur: Item[] = [];
      let flags: boolean[] = [];
      const flush = (bullet = false) => {
        if (!cur.length) return;
        let list = cur;
        let f = flags;
        let isBullet = bullet;
        if (list.length > 1 && BULLET.test(list[0].str.trim())) {
          keep(list[0]);
          list = list.slice(1);
          f = f.slice(1);
          isBullet = true;
        }
        const text = joinItems(list, f);
        const u0 = list[0].u;
        const u1 = Math.max(...list.map((i) => i.u + i.w));
        const main = list.reduce((m, i) => (i.str.length > m.str.length ? i : m));
        const chars = list.reduce((s, i) => s + i.str.length, 0);
        const boldChars = list.filter((i) => i.bold).reduce((s, i) => s + i.str.length, 0);
        const italicChars = list.filter((i) => i.italic).reduce((s, i) => s + i.str.length, 0);
        if (!isTranslatable(text) || u1 - u0 <= 0) {
          list.forEach(keep);
        } else {
          segments.push({
            angle,
            u0,
            u1,
            v: main.v,
            vMin: Math.min(...list.map((i) => i.v)),
            vMax: Math.max(...list.map((i) => i.v)),
            size: main.size,
            bold: boldChars > chars * 0.6,
            italic: italicChars > chars * 0.6,
            family: main.family,
            text,
            bullet: isBullet,
          });
        }
        cur = [];
        flags = [];
      };
      let pendingBullet = false;
      for (const it of row.items) {
        if (DOTS.test(it.str)) {
          flush(pendingBullet);
          pendingBullet = false;
          keep(it);
          continue;
        }
        const prev = cur[cur.length - 1];
        if (prev) {
          const end = prev.u + prev.w;
          const gap = it.u - end;
          const ruled = vRules.some(
            (r) => r.x0 >= end - 1 && r.x0 <= it.u + 1 && r.y0 <= row.v + 1 && r.y1 >= row.v + row.size * 0.4
          );
          const isMarker = cur.length === 1 && BULLET.test(prev.str.trim());
          if (ruled || gap > row.size * (isMarker ? 3.5 : 1.15) || gap < -row.size * 1.5) {
            if (isMarker) {
              keep(prev);
              cur = [];
              flags = [];
              pendingBullet = true;
            } else {
              flush(pendingBullet);
              pendingBullet = false;
            }
          }
        }
        const last = cur[cur.length - 1];
        flags.push(
          !!last && spaces.some((s) => s.angle === angle && Math.abs(s.v - it.v) < 1 && s.u >= last.u + last.w - 1 && s.u < it.u)
        );
        cur.push(it);
      }
      flush(pendingBullet);
    }
  }

  // 3. Ghép các đoạn thành khối (paragraph)
  segments.sort((a, b) => a.angle - b.angle || b.v - a.v || a.u0 - b.u0);
  const groups: Segment[][] = [];
  const hRules = new Map<number, Rect[]>();
  for (const angle of angles) hRules.set(angle, rules.map((r) => rectToFrame(angle, r)).filter((r) => r.y1 - r.y0 < 2.5));

  for (const s of segments) {
    let best: Segment[] | null = null;
    let bestD = Infinity;
    if (!s.bullet) {
      for (const g of groups) {
        const last = g[g.length - 1];
        if (last.angle !== s.angle) continue;
        const d = last.v - s.v;
        if (d < s.size * 0.75 || d > s.size * 1.85 || d >= bestD) continue;
        if (Math.abs(last.size - s.size) > s.size * 0.08 || last.bold !== s.bold || last.family !== s.family) continue;
        if (g.length > 1) {
          const lead = g[g.length - 2].v - last.v;
          if (Math.abs(d - lead) > s.size * 0.22) continue;
        }
        const gx0 = Math.min(...g.map((x) => x.u0));
        const gx1 = Math.max(...g.map((x) => x.u1));
        const overlap = Math.min(gx1, s.u1) - Math.max(gx0, s.u0);
        if (overlap <= 0) continue;
        const bodyLeft = g.length > 1 ? Math.min(...g.slice(1).map((x) => x.u0)) : last.u0;
        const leftOk =
          Math.abs(s.u0 - bodyLeft) < s.size * 0.8 ||
          (g.length === 1 && last.u0 - s.u0 > 0 && last.u0 - s.u0 < s.size * 3.5) ||
          (g.length === 1 && last.bullet && Math.abs(s.u0 - last.u0) < s.size * 2);
        const centered = Math.abs((s.u0 + s.u1) / 2 - (last.u0 + last.u1) / 2) < s.size * 0.6;
        if (!leftOk && !centered) continue;
        if (hRules.get(s.angle)!.some((r) => r.y0 < last.v && r.y0 > s.v + s.size * 0.6 && r.x0 < s.u1 && r.x1 > s.u0))
          continue;

        // Dòng trước có thực sự "bị xuống dòng" không?
        const right = Math.max(gx1, s.u1);
        const firstWord = s.text.split(" ")[0];
        const firstW = CJK.test(firstWord) ? s.size : ((s.u1 - s.u0) * firstWord.length) / Math.max(1, s.text.length);
        const lower = /^[\p{Ll}]/u.test(s.text);
        const dangling = /[-,;(]$|\b(the|a|an|of|and|or|to|in|for|with|by|on|that|is|are)$/i.test(last.text);
        if (!lower && !dangling) {
          if (leftOk && last.u1 + firstW + s.size * 0.3 < right - s.size * 0.8) continue;
          if (right - gx0 < s.size * 13) continue;
          if (/[.!?:]$/.test(last.text) && last.u1 < right - s.size * 2) continue;
        }
        if (leftOk && !centered && last.u1 - last.u0 < (s.u1 - s.u0) * 0.6) continue;
        best = g;
        bestD = d;
      }
    }
    if (best) best.push(s);
    else groups.push([s]);
  }

  const blocks: Block[] = groups.map((g, i) => {
    const first = g[0];
    const x0 = Math.min(...g.map((s) => s.u0));
    const x1 = Math.max(...g.map((s) => s.u1));
    const size = first.size;
    const leading = g.length > 1 ? (first.v - g[g.length - 1].v) / (g.length - 1) : size * 1.2;
    let align: Align = "left";
    let justify = false;
    if (g.length > 1) {
      const lefts = g.slice(1).map((s) => s.u0);
      const rights = g.slice(0, -1).map((s) => s.u1);
      const spread = (a: number[]) => Math.max(...a) - Math.min(...a);
      const centers = g.map((s) => (s.u0 + s.u1) / 2);
      const allLefts = g.map((s) => s.u0);
      if (spread(centers) < size * 0.6 && spread(allLefts) > size * 0.8) align = "center";
      else if (spread(g.map((s) => s.u1)) < size * 0.3 && spread(allLefts) > size) align = "right";
      else justify = g.length > 2 && spread(lefts) < size * 0.3 && spread(rights) < size * 0.12;
    }
    let text = first.text;
    for (let k = 1; k < g.length; k++) {
      const t = g[k].text;
      if (/\p{L}-$/u.test(text) && /^\p{Ll}/u.test(t)) text = text.slice(0, -1) + t;
      else if (CJK.test(text.slice(-1)) && CJK.test(t[0])) text += t;
      else text += " " + t;
    }
    let prefix = "";
    let leader: string | null = null;
    const bulletMatch = text.match(/^([•●○▪▫◦‣∙■□◆◇▶►▸➢➤✓✔✗❖\uE000-\uF8FF\-–—*])\s+(?=\S)/);
    if (bulletMatch) {
      prefix = /[\uE000-\uF8FF]/.test(bulletMatch[1]) ? "•  " : `${bulletMatch[1]}  `;
      text = text.slice(bulletMatch[0].length);
    }
    const toc = text.match(/^(.*?\S)\s*(?:\.\s?|…|·\s?){4,}\s*([\divxlc]{0,6})$/i);
    if (toc && g.length === 1) {
      text = toc[1];
      leader = toc[2];
    }
    return {
      prefix,
      hang: prefix && g.length > 1 ? Math.max(0, g[1].u0 - first.u0) : 0,
      leader,
      id: firstId + i,
      page,
      angle: first.angle,
      lines: g.map((s) => ({ u0: s.u0, u1: s.u1, v: s.v, vMin: s.vMin, vMax: s.vMax, size: s.size })),
      text,
      x0,
      x1,
      size,
      leading,
      align,
      justify,
      indent: !prefix && g.length > 1 && first.u0 - g[1].u0 > size * 0.8 ? first.u0 - g[1].u0 : 0,
      bold: first.bold,
      italic: first.italic,
      family: first.family,
    };
  });

  return { blocks, kept };
}
