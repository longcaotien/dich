/** Cấu hình pdf.js cho bản build một tệp: worker được nhúng và chạy qua Blob URL. */
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import workerCode from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?raw";

pdfjs.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([workerCode], { type: "text/javascript" }));

const CDN = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/";

export const PDFJS_PARAMS = {
  cMapUrl: `${CDN}cmaps/`,
  cMapPacked: true,
  standardFontDataUrl: `${CDN}standard_fonts/`,
};

export { pdfjs };
