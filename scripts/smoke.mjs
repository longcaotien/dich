// Kiểm tra thật: tải mô hình và dịch thử (chạy trong GitHub Actions).
import { pipeline } from "@huggingface/transformers";

const cases = [
  ["Xenova/opus-mt-en-vi", [">>vie<< The meeting starts at nine o'clock.", ">>vie<< Please sign the contract."], {}],
  ["Xenova/opus-mt-vi-en", ["Hôm nay trời đẹp.", "Vui lòng ký hợp đồng."], {}],
  ["Xenova/opus-mt-en-zh", [">>cmn_Hans<< Please sign the contract."], {}],
  ["Xenova/m2m100_418M", ["Please sign the contract."], { src_lang: "en", tgt_lang: "ja" }],
];

for (const [model, texts, extra] of cases) {
  const t0 = Date.now();
  const translator = await pipeline("translation", model, { dtype: "q8" });
  const t1 = Date.now();
  const out = await translator(texts, { max_new_tokens: 128, no_repeat_ngram_size: 4, ...extra });
  console.log(model, `tải ${t1 - t0} ms, dịch ${Date.now() - t1} ms`, JSON.stringify(out.map((o) => o.translation_text)));
  if (out.length !== texts.length || out.some((o) => !o.translation_text.trim())) throw new Error(`${model}: bản dịch rỗng`);
  await translator.dispose();
}
