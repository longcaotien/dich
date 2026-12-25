/** Chọn mô hình ONNX (Transformers.js) cho từng cặp ngôn ngữ. */
export interface Hop {
  model: string;
  /** câu lệnh chọn ngôn ngữ đích của một số mô hình OPUS-MT */
  prefix?: string;
  src?: string;
  tgt?: string;
}

const opus = (pair: string, prefix?: string): Hop => ({ model: `Xenova/opus-mt-${pair}`, prefix });

const TO_EN: Record<string, Hop> = {
  ...Object.fromEntries(["vi", "zh", "ja", "ko", "fr", "de", "es", "it", "ru", "id", "th"].map((l) => [l, opus(`${l}-en`)])),
  pt: opus("ROMANCE-en"),
};

const FROM_EN: Record<string, Hop> = {
  ...Object.fromEntries(["fr", "de", "es", "it", "ru", "id"].map((l) => [l, opus(`en-${l}`)])),
  vi: opus("en-vi", ">>vie<< "),
  zh: opus("en-zh", ">>cmn_Hans<< "),
  pt: opus("en-ROMANCE", ">>pt<< "),
};

/** Các bước OPUS-MT (bắc cầu qua tiếng Anh nếu cần); null nếu không hỗ trợ. */
export function opusRoute(src: string, tgt: string): Hop[] | null {
  const hops: (Hop | undefined)[] = [];
  if (src !== "en") hops.push(TO_EN[src]);
  if (tgt !== "en") hops.push(FROM_EN[tgt]);
  return hops.every(Boolean) ? (hops as Hop[]) : null;
}

export const m2mRoute = (src: string, tgt: string): Hop[] => [{ model: "Xenova/m2m100_418M", src, tgt }];
