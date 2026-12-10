// Canvas-free path for scanned PDFs: read the page's operator list, find the full-page image XObject, take pdf.js's decoded pixels.
// Run with @napi-rs/canvas NOT resolvable to prove no canvas is needed:  node --import ./pdf/block-canvas.mjs pdf/image-extract-nocanvas.mjs <pdf>
import { readFileSync } from 'node:fs';
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs'); globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
const t0 = performance.now();
const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(process.argv[2])), disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, verbosity: 0 }).promise;
const page = await doc.getPage(1); const ops = await page.getOperatorList(); const OPS = pdfjs.OPS;
const t1 = performance.now(); let found = [];
for (let i = 0; i < ops.fnArray.length; i++) if (ops.fnArray[i] === OPS.paintImageXObject) found.push(ops.argsArray[i][0]);
for (const id of found) {
  const img = await new Promise((res) => page.objs.get(id, res));
  console.log(JSON.stringify({ id, width: img.width, height: img.height, kind: img.kind, bytes: img.data?.length, bitmap: !!img.bitmap, opsMs: +(t1 - t0).toFixed(0), decodeMs: +(performance.now() - t1).toFixed(0), rssMB: +(process.memoryUsage().rss / 1048576).toFixed(0) }));
}
console.log('image ops', found.length, 'total ops', ops.fnArray.length);
process.exit(0);
