/** Cấu hình pdf.js cho bản build một tệp: worker được nhúng và chạy qua Blob URL. */
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import workerCode from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?raw";

pdfjs.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([workerCode], { type: "text/javascript" }));

const CDN = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/";

/* pdf.js mặc định dùng canvas/SVG của DOM (document), không tồn tại trong Web Worker.
   Các factory dưới đây chỉ dùng OffscreenCanvas (hoặc canvas DOM nếu không có OffscreenCanvas). */
const makeCanvas = (w: number, h: number): any =>
  typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(w, h)
    : Object.assign(document.createElement("canvas"), { width: w, height: h });

class WorkerCanvasFactory {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  constructor(_opts?: unknown) {}
  create(width: number, height: number) {
    if (width <= 0 || height <= 0) throw new Error("Invalid canvas size");
    const canvas = makeCanvas(width, height);
    return { canvas, context: canvas.getContext("2d", { willReadFrequently: true }) };
  }
  reset(cc: any, width: number, height: number) {
    if (!cc.canvas) throw new Error("Canvas is not specified");
    cc.canvas.width = width;
    cc.canvas.height = height;
  }
  destroy(cc: any) {
    if (cc.canvas) {
      cc.canvas.width = 0;
      cc.canvas.height = 0;
    }
    cc.canvas = null;
    cc.context = null;
  }
}

/* Không dùng bộ lọc SVG (chỉ cần cho hiển thị HCM/độ tương phản cao). */
class WorkerFilterFactory {
  addFilter() {
    return "none";
  }
  addHCMFilter() {
    return "none";
  }
  addAlphaFilter() {
    return "none";
  }
  addLuminosityFilter() {
    return "none";
  }
  addHighlightHCMFilter() {
    return "none";
  }
  destroy() {}
}

export const PDFJS_PARAMS = {
  cMapUrl: `${CDN}cmaps/`,
  cMapPacked: true,
  standardFontDataUrl: `${CDN}standard_fonts/`,
  // Tránh nhánh đọc document.baseURI và đường FontFace của DOM.
  useWorkerFetch: true,
  disableFontFace: true,
  useSystemFonts: false,
  CanvasFactory: WorkerCanvasFactory,
  FilterFactory: WorkerFilterFactory,
};

export { pdfjs };
