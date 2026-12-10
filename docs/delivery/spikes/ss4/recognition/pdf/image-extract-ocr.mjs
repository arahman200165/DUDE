// scanned PDF page -> pdf.js image extraction (no canvas) -> PPM/BMP/PNG on disk; prints timings. Then tess OCR on the PPM via the pool shape.
import { readFileSync, writeFileSync } from 'node:fs'; import { resolve } from 'node:path';
import { rgbaOrRgbTo24, toPpm, toBmp, toPng } from './raw-to-image.mjs';
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs'); globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(process.argv[2])), disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, verbosity: 0 }).promise;
const page = await doc.getPage(1); const ops = await page.getOperatorList();
const id = ops.argsArray[ops.fnArray.indexOf(pdfjs.OPS.paintImageXObject)][0]; const img = await new Promise(r => page.objs.get(id, r));
const rgb = rgbaOrRgbTo24(img); const T = (f) => { const t = performance.now(); const o = f(); return [o, +(performance.now() - t).toFixed(0)]; };
const [ppm, msPpm] = T(() => toPpm(img.width, img.height, rgb)); const [bmp, msBmp] = T(() => toBmp(img.width, img.height, rgb)); const [png, msPng] = T(() => toPng(img.width, img.height, rgb, 1));
writeFileSync('pdf-render/extracted.ppm', ppm); writeFileSync('pdf-render/extracted.bmp', bmp); writeFileSync('pdf-render/extracted.png', png);
console.log(JSON.stringify({ px: `${img.width}x${img.height}`, ppmKB: ppm.length >> 10, ppmMs: msPpm, bmpKB: bmp.length >> 10, bmpMs: msBmp, pngKB: png.length >> 10, pngMs: msPng }));
process.exit(0);
