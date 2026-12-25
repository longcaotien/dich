import { pipeline } from "@huggingface/transformers";
const heads = ["Service agreement", "Introduction", "Table of contents", "Payment terms", "The meeting starts at nine o'clock."];
const run = async (model, texts, extra = {}) => {
  const t = await pipeline("translation", model, { dtype: "q8" });
  for (const [label, list] of texts)
    console.log("PROBE", model, label, JSON.stringify((await t(list, { max_new_tokens: 64, no_repeat_ngram_size: 4, ...extra })).map((o) => o.translation_text)));
  await t.dispose();
};
await run("Xenova/opus-mt-en-vi", [
  ["plain", heads.map((h) => ">>vie<< " + h)],
  ["dot", heads.map((h) => ">>vie<< " + h.replace(/\.?$/, "."))],
  ["noprefix-dot", heads.map((h) => h.replace(/\.?$/, "."))],
]);
for (const h of heads) await run("Xenova/opus-mt-en-vi", [["single-dot", [">>vie<< " + h.replace(/\.?$/, ".")]]]);
await run("Xenova/opus-mt-en-zh", [["noprefix", heads], ["dot", heads.map((h) => h.replace(/\.?$/, "."))]]);
await run("Xenova/opus-mt-en-ROMANCE", [["pt", heads.map((h) => ">>pt<< " + h.replace(/\.?$/, "."))]]);
await run("Xenova/m2m100_418M", [["vi", heads]], { src_lang: "en", tgt_lang: "vi" });
