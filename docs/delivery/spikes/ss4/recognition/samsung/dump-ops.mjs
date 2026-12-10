const fs = await import('node:fs'); const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs'); globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(process.argv[2])), verbosity: 0 }).promise; const page = await doc.getPage(1); const ops = await page.getOperatorList();
const names = Object.fromEntries(Object.entries(pdfjs.OPS).map(([k, v]) => [v, k])); const lim = +process.argv[3] || 30;
console.log('ops', ops.fnArray.length); for (let i = 0; i < Math.min(lim, ops.fnArray.length); i++) { const a = ops.argsArray[i]; console.log(i, names[ops.fnArray[i]], JSON.stringify(a, (k, v) => ArrayBuffer.isView(v) ? Array.from(v).slice(0, 24).map(x => +x.toFixed?.(2) ?? x) : v).slice(0, 300)); }
const hist = {}; for (const f of ops.fnArray) hist[names[f]] = (hist[names[f]] || 0) + 1; console.log(hist); process.exit(0);
