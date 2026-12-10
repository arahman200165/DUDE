'use strict';
// Render PDF pages to images with pdfjs-dist (legacy build, 6.5.438) + @napi-rs/canvas in Node, as the Hub document worker would.
// Caps per page: DPI 300 by default, then scale down so that neither side exceeds MAX_SIDE and the area stays under MAX_PIXELS.
const MAX_SIDE = 10000, MAX_PIXELS = 40e6; // the part-A guard limits; Windows OCR refuses > 10 000 per side
// pdf.js's own NodeCanvasFactory does createRequire(import.meta.url), which a CJS bundle cannot do, so the Hub would pass this factory (and set DOMMatrix/Path2D) with a canvas module it loaded itself.
function makeFactory(canvasMod) {
  return class {
    constructor() {}
    create(w, h) { if (w <= 0 || h <= 0) throw new Error('Invalid canvas size'); const canvas = canvasMod.createCanvas(w, h); return { canvas, context: canvas.getContext('2d', { willReadFrequently: true }) }; }
    reset(cc, w, h) { cc.canvas.width = w; cc.canvas.height = h; }
    destroy(cc) { cc.canvas.width = cc.canvas.height = 0; cc.canvas = null; cc.context = null; }
    getNoAlphaContext(canvas) { return canvas.getContext('2d', { alpha: false, willReadFrequently: true }); }
  };
}
async function load(bytes) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  globalThis.pdfjsWorker ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const task = pdfjs.getDocument({ ...(globalThis.__NATIVE_CANVAS__ ? { CanvasFactory: makeFactory(globalThis.__NATIVE_CANVAS__) } : {}), data: new Uint8Array(bytes), disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, enableXfa: false, disableAutoFetch: true, disableStream: true, disableRange: true, verbosity: 0 });
  return { pdfjs, task, doc: await task.promise };
}
function scaleFor(w, h, dpi = 300) {
  let s = dpi / 72; let capped = false;
  const sideCap = MAX_SIDE / Math.max(w, h), areaCap = Math.sqrt(MAX_PIXELS / (w * h));
  if (s > Math.min(sideCap, areaCap)) { s = Math.min(sideCap, areaCap); capped = true; }
  return { scale: s, capped, effectiveDpi: +(s * 72).toFixed(0) };
}
async function renderPage(doc, n, { dpi = 300, format = 'png' } = {}) {
  const page = await doc.getPage(n);
  const base = page.getViewport({ scale: 1 }); const sc = scaleFor(base.width, base.height, dpi);
  const vp = page.getViewport({ scale: sc.scale });
  const { createCanvas } = globalThis.__NATIVE_CANVAS__ || require('@napi-rs/canvas');
  const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height)); const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  const t0 = process.hrtime.bigint();
  await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;
  const t1 = process.hrtime.bigint();
  const buf = format === 'jpeg' ? canvas.toBuffer('image/jpeg', 90) : canvas.toBuffer('image/png');
  const t2 = process.hrtime.bigint();
  page.cleanup();
  return { buf, width: canvas.width, height: canvas.height, ...sc, renderMs: Number(t1 - t0) / 1e6, encodeMs: Number(t2 - t1) / 1e6 };
}
module.exports = { load, renderPage, scaleFor, MAX_SIDE, MAX_PIXELS };
