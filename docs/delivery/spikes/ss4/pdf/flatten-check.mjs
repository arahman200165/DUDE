import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { loadImage, createCanvas } from '@napi-rs/canvas';
import { flatten } from './lib/pdflib-writer.mjs';
const sh = (...a) => spawnSync('sh', ['tools/pdftools.sh', ...a], { encoding: 'utf8' });
for (const [src, tag] of [['out/b-pdflib.pdf', 'b'], ['out/a-pdfjs.pdf', 'a']]) {
  const { bytes, burned } = await flatten(new Uint8Array(readFileSync(src)));
  const out = `out/${tag}-flattened.pdf`; writeFileSync(out, bytes);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const pg = await doc.getPage(1); const annots = await pg.getAnnotations(); const text = (await pg.getTextContent()).items.map((i) => i.str).join(' ');
  const q = sh('qpdf', '--check', out);
  sh('mutool', 'draw', '-r', '72', '-o', `out/render/${tag}-flat.png`, out, '1');
  sh('mutool', 'draw', '-r', '72', '-o', `out/render/${tag}-annrender.png`, src, '1');
  const px = async (f) => { const im = await loadImage(f); const c = createCanvas(im.width, im.height); const g = c.getContext('2d'); g.drawImage(im, 0, 0); return g.getImageData(0, 0, im.width, im.height).data; };
  const a = await px(`out/render/${tag}-annrender.png`), b = await px(`out/render/${tag}-flat.png`);
  let ch = 0; for (let k = 0; k < a.length; k += 4) if (Math.abs(a[k] - b[k]) + Math.abs(a[k + 1] - b[k + 1]) + Math.abs(a[k + 2] - b[k + 2]) > 24) ch++;
  console.log(JSON.stringify({ src, burned, bytes: bytes.length, annotsLeft: annots.length, qpdf: q.status, textStillExtractable: text.includes('quick brown fox'), pixelsDifferingFromAnnotatedRender: ch, totalPixels: a.length / 4 }));
}
