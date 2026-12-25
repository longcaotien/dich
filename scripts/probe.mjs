import { pipeline } from "@huggingface/transformers";
const heads = ["Service agreement", "Introduction", "Payment terms", "The meeting starts at nine o'clock.", "Either party may terminate this contract with thirty days written notice."];
const show = async (model, dtype, texts, extra = {}) => {
  try {
    const t = await pipeline("translation", model, { dtype });
    const t0 = Date.now();
    const out = [];
    for (const x of texts) out.push((await t(x, { max_new_tokens: 64, ...extra }))[0].translation_text.slice(0, 90));
    console.log("PROBE", model, JSON.stringify(dtype), `${Date.now() - t0}ms one-by-one`, JSON.stringify(out));
    const b = await t(texts, { max_new_tokens: 64, ...extra });
    console.log("PROBE", model, JSON.stringify(dtype), "batch", JSON.stringify(b.map((o) => o.translation_text.slice(0, 90))));
    await t.dispose();
  } catch (e) { console.log("PROBE", model, JSON.stringify(dtype), "ERR", e.message.slice(0, 200)); }
};
for (const d of ["q8", "fp32", "q4", "fp16", { encoder_model: "fp32", decoder_model_merged: "q8" }, { encoder_model: "q8", decoder_model_merged: "fp32" }]) {
  await show("Xenova/opus-mt-en-vi", d, heads.map((h) => ">>vie<< " + h));
  await show("Xenova/opus-mt-en-zh", d, heads);
}
for (const d of ["q8", { encoder_model: "fp16", decoder_model_merged: "q8" }, { encoder_model: "q8", decoder_model_merged: "q4" }])
  await show("Xenova/m2m100_418M", d, heads, { src_lang: "en", tgt_lang: "vi" });
