// Kiểm tra đầu-cuối trên trình duyệt thật: tải PDF → dịch → nhận PDF mới.
// ENGINE=browser dùng Translator giả lập; ENGINE=opus chạy mô hình thật.
import { createRequire } from "module";
import { readFileSync, writeFileSync } from "fs";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? "playwright");
const engine = process.env.ENGINE ?? "opus";
const url = process.env.URL ?? "http://localhost:4173/";

const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
const page = doc.addPage([595, 842]);
["Service agreement", "The meeting starts at nine o'clock.", "Please sign the contract and return it to us."].forEach((t, i) =>
  page.drawText(t, { x: 60, y: 760 - i * 40, size: 14, font })
);

const browser = await chromium.launch();
const tab = await browser.newPage();
const errors = [];
tab.on("pageerror", (e) => errors.push(e.message));
tab.on("console", (m) => m.type() === "error" && console.log("console:", m.text().slice(0, 300)));
tab.on("crash", () => console.log("Trang bị sập (thiếu bộ nhớ?)"));

if (process.env.FONT_DIR)
  await tab.route("https://cdn.jsdelivr.net/npm/@expo-google-fonts/**", (route) => {
    const [, pkg, path] = route.request().url().match(/@expo-google-fonts\/([^@]+)@[^/]+\/(.+)$/);
    route.fulfill({ body: readFileSync(`${process.env.FONT_DIR}/${pkg}/${path}`) });
  });
if (engine === "browser")
  await tab.addInitScript(() => {
    window.Translator = {
      availability: async () => "available",
      // Giống Chrome thật: chỉ tạo được ngay sau thao tác của người dùng.
      create: async () => {
        if (!navigator.userActivation.isActive) throw new DOMException("no gesture", "NotAllowedError");
        return { translate: async (t) => `Bản dịch: ${t}`, destroy() {} };
      },
    };
  });

await tab.goto(url);
await tab.getByLabel("Cách dịch").selectOption(engine);
await tab.locator('input[type="file"]').setInputFiles({
  name: "sample.pdf",
  mimeType: "application/pdf",
  buffer: Buffer.from(await doc.save()),
});
await tab.getByRole("button", { name: "Bắt đầu dịch" }).click();
const link = tab.getByRole("link", { name: /Tải PDF đã dịch/ });
// In tiến độ định kỳ để khi treo còn biết đang kẹt ở bước nào
const log = setInterval(async () => {
  const state = await tab.locator("main .tabular-nums").first().locator("..").innerText().catch(() => "");
  console.log(`[${engine}]`, state.replace(/\s+/g, " "), "| Translator API:", await tab.evaluate(() => "Translator" in self));
}, 30_000);
await link.or(tab.getByRole("alert")).waitFor({ timeout: 600_000 }).finally(() => clearInterval(log));
if (await tab.getByRole("alert").count()) throw new Error(await tab.getByRole("alert").innerText());

console.log((await tab.locator("main").innerText()).match(/Bộ máy dịch đã dùng.*|\d+\/\d+/g));
const [download] = await Promise.all([tab.waitForEvent("download"), link.click()]);
await download.saveAs("e2e-result.pdf");
if (process.env.SHOT) await tab.screenshot({ path: process.env.SHOT, fullPage: true });
await browser.close();

const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
const out = await pdfjs.getDocument({ data: new Uint8Array(readFileSync("e2e-result.pdf")) }).promise;
const text = (await (await out.getPage(1)).getTextContent()).items.map((i) => i.str).join(" ");
console.log("Nội dung PDF sau dịch:", text);
if (errors.length) throw new Error(errors.join("\n"));
if (!/[àáạảãâăèéẹẻẽêìíịỉĩòóọỏõôơùúụủũưỳýỵỷỹđ]/i.test(text)) throw new Error("PDF không có chữ tiếng Việt");
