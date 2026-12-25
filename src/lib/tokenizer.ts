/** Bộ tách lệnh cho content stream của PDF. Giữ vị trí byte để chỉ sửa đúng đoạn cần sửa. */

export type Operand =
  | { t: "num"; v: number }
  | { t: "name"; v: string }
  | { t: "str"; v: Uint8Array }
  | { t: "arr"; v: Operand[] }
  | { t: "other" };

export interface Operation {
  op: string;
  args: Operand[];
  start: number;
  end: number;
}

const isWs = (c: number) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
const isDelim = (c: number) =>
  c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
const isRegular = (c: number) => !isWs(c) && !isDelim(c);

const hexVal = (c: number) => {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
};

export function parseContent(data: Uint8Array): Operation[] {
  const ops: Operation[] = [];
  const n = data.length;
  let i = 0;

  const skip = () => {
    while (i < n) {
      if (isWs(data[i])) i++;
      else if (data[i] === 37) {
        while (i < n && data[i] !== 10 && data[i] !== 13) i++;
      } else break;
    }
  };

  const readWord = () => {
    let s = "";
    while (i < n && isRegular(data[i])) s += String.fromCharCode(data[i++]);
    return s;
  };

  const readLiteral = (): Uint8Array => {
    const out: number[] = [];
    let depth = 1;
    i++;
    while (i < n) {
      let c = data[i++];
      if (c === 92) {
        c = data[i++];
        if (c === 110) out.push(10);
        else if (c === 114) out.push(13);
        else if (c === 116) out.push(9);
        else if (c === 98) out.push(8);
        else if (c === 102) out.push(12);
        else if (c >= 48 && c <= 55) {
          let v = c - 48;
          for (let k = 0; k < 2 && data[i] >= 48 && data[i] <= 55; k++) v = v * 8 + (data[i++] - 48);
          out.push(v & 255);
        } else if (c === 13) {
          if (data[i] === 10) i++;
        } else if (c !== 10) out.push(c);
        continue;
      }
      if (c === 40) depth++;
      else if (c === 41) {
        depth--;
        if (depth === 0) break;
      } else if (c === 13) {
        if (data[i] === 10) i++;
        c = 10;
      }
      out.push(c);
    }
    return Uint8Array.from(out);
  };

  const readHex = (): Uint8Array => {
    const digits: number[] = [];
    i++;
    while (i < n && data[i] !== 62) {
      const h = hexVal(data[i++]);
      if (h >= 0) digits.push(h);
    }
    i++;
    if (digits.length % 2) digits.push(0);
    const out = new Uint8Array(digits.length / 2);
    for (let k = 0; k < out.length; k++) out[k] = digits[2 * k] * 16 + digits[2 * k + 1];
    return out;
  };

  /** Đọc một toán hạng; trả về chuỗi nếu đó là toán tử. */
  const readObject = (): Operand | string | null => {
    skip();
    if (i >= n) return null;
    const c = data[i];
    if (c === 40) return { t: "str", v: readLiteral() };
    if (c === 60) {
      if (data[i + 1] === 60) {
        i += 2;
        for (;;) {
          skip();
          if (i >= n) break;
          if (data[i] === 62 && data[i + 1] === 62) {
            i += 2;
            break;
          }
          if (readObject() === null) break;
        }
        return { t: "other" };
      }
      return { t: "str", v: readHex() };
    }
    if (c === 91) {
      i++;
      const items: Operand[] = [];
      for (;;) {
        skip();
        if (i >= n) break;
        if (data[i] === 93) {
          i++;
          break;
        }
        const o = readObject();
        if (o === null) break;
        if (typeof o !== "string") items.push(o);
      }
      return { t: "arr", v: items };
    }
    if (c === 47) {
      i++;
      const raw = readWord();
      return { t: "name", v: raw.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) };
    }
    if (isDelim(c)) {
      i++;
      return { t: "other" };
    }
    const w = readWord();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) return { t: "num", v: parseFloat(w) };
    if (/^[+-]*\.?\d/.test(w)) return { t: "num", v: parseFloat(w.replace(/^[+-]+/, "-")) || 0 };
    if (w === "true" || w === "false" || w === "null") return { t: "other" };
    return w;
  };

  let args: Operand[] = [];
  let start = -1;
  while (i < n) {
    skip();
    if (i >= n) break;
    const at = i;
    const o = readObject();
    if (o === null) break;
    if (start < 0) start = at;
    if (typeof o !== "string") {
      args.push(o);
      continue;
    }
    if (o === "BI") {
      // Ảnh nội tuyến: bỏ qua nguyên khối, không bao giờ chỉnh sửa.
      for (;;) {
        const k = readObject();
        if (k === null || k === "ID") break;
      }
      i++;
      while (i < n) {
        if (data[i] === 69 && data[i + 1] === 73 && isWs(data[i - 1]) && (i + 2 >= n || !isRegular(data[i + 2]))) {
          i += 2;
          break;
        }
        i++;
      }
    }
    ops.push({ op: o, args, start, end: i });
    args = [];
    start = -1;
  }
  return ops;
}
