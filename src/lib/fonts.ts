/** Nhúng font Unicode (đủ dấu tiếng Việt), tự chuyển font dự phòng cho ký tự thiếu. */
import { PDFDocument, PDFFont } from "@cantoo/pdf-lib";
import * as fontkit from "@cantoo/fontkit";
import type { FontStyle } from "./analyze";

export type FontFetcher = (url: string) => Promise<Uint8Array>;

const CDN = "https://cdn.jsdelivr.net/npm/@expo-google-fonts/";

const PACKS: Record<string, { pkg: string; file: string; ver: string; italic: boolean }> = {
  sans: { pkg: "noto-sans", file: "NotoSans", ver: "0.4.2", italic: true },
  serif: { pkg: "noto-serif", file: "NotoSerif", ver: "0.4.2", italic: true },
  mono: { pkg: "noto-sans-mono", file: "NotoSansMono", ver: "0.4.2", italic: false },
  sc: { pkg: "noto-sans-sc", file: "NotoSansSC", ver: "0.4.4", italic: false },
  jp: { pkg: "noto-sans-jp", file: "NotoSansJP", ver: "0.4.4", italic: false },
  kr: { pkg: "noto-sans-kr", file: "NotoSansKR", ver: "0.4.4", italic: false },
  thai: { pkg: "noto-sans-thai", file: "NotoSansThai", ver: "0.4.2", italic: false },
};

export function fontUrl(pack: string, bold: boolean, italic: boolean) {
  const p = PACKS[pack];
  const style = (bold ? "700Bold" : "400Regular") + (italic && p.italic ? "_Italic" : "");
  return `${CDN}${p.pkg}@${p.ver}/${style}/${p.file}_${style}.ttf`;
}

export const browserFetcher: FontFetcher = async (url) => {
  const cache = "caches" in globalThis ? await caches.open("pdf-translator-fonts").catch(() => null) : null;
  const hit = await cache?.match(url);
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Không tải được font (${res.status}). Hãy kiểm tra kết nối mạng.`);
  await cache?.put(url, res.clone()).catch(() => {});
  return new Uint8Array(await res.arrayBuffer());
};

interface Loaded {
  font: PDFFont;
  chars: Set<number>;
}

export interface Run {
  text: string;
  font: PDFFont;
}

export class FontBook {
  private loaded = new Map<string, Promise<Loaded>>();
  private ready = new Map<string, Loaded>();

  constructor(
    private doc: PDFDocument,
    private fetcher: FontFetcher,
    /** ngôn ngữ đích: quyết định font chính cho CJK / Thái */
    private script: "latin" | "sc" | "jp" | "kr" | "thai"
  ) {
    doc.registerFontkit(((fontkit as any).default ?? fontkit) as any);
  }

  private load(url: string): Promise<Loaded> {
    let p = this.loaded.get(url);
    if (!p) {
      p = (async () => {
        const bytes = await this.fetcher(url);
        // Tắt ligature để không sinh "chữ ghép" và để phép đo khớp với khi vẽ.
        // Tắt ccmp (trừ tiếng Thái): nếu không "ị" bị tách thành "i" + dấu, sao chép/tìm kiếm ra sai chữ.
        const font = await this.doc.embedFont(bytes, {
          subset: true,
          features: { liga: false, dlig: false, clig: false, hlig: false, calt: false, ccmp: url.includes("thai") },
        });
        const l = { font, chars: new Set(font.getCharacterSet()) };
        this.ready.set(url, l);
        return l;
      })();
      this.loaded.set(url, p);
    }
    return p;
  }

  private chain(style: FontStyle): string[] {
    const base = fontUrl(style.family, style.bold, style.italic);
    if (this.script === "latin") return [base, fontUrl("sans", style.bold, false), fontUrl("sc", style.bold, false)];
    return [fontUrl(this.script, style.bold, false), base, fontUrl("sc", style.bold, false)];
  }

  /** Nạp trước đúng những font cần thiết cho đoạn text này. */
  async prepare(text: string, style: FontStyle): Promise<void> {
    let missing = [...new Set([...text])].map((c) => c.codePointAt(0)!).filter((c) => c > 32);
    for (const url of this.chain(style)) {
      if (!missing.length && this.ready.has(this.chain(style)[0])) break;
      const l = await this.load(url);
      missing = missing.filter((c) => !l.chars.has(c));
    }
  }

  runs(text: string, style: FontStyle): Run[] {
    const fonts = this.chain(style)
      .map((u) => this.ready.get(u))
      .filter(Boolean) as Loaded[];
    const out: Run[] = [];
    for (const ch of text) {
      const code = ch.codePointAt(0)!;
      let char = ch;
      let f = fonts.find((l) => l.chars.has(code));
      if (!f) {
        if (code >= 0xe000 && code <= 0xf8ff) char = "•";
        else char = /\s/.test(ch) ? " " : "?";
        f = fonts.find((l) => l.chars.has(char.codePointAt(0)!)) ?? fonts[0];
      }
      const last = out[out.length - 1];
      if (last && last.font === f.font) last.text += char;
      else out.push({ text: char, font: f.font });
    }
    return out;
  }

  width(text: string, style: FontStyle, size: number): number {
    return this.runs(text, style).reduce((s, r) => s + r.font.widthOfTextAtSize(r.text, size), 0);
  }
}
