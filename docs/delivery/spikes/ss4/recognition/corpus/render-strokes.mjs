// Renders each stroke set to a PNG (black ink, white page, pressure -> width). Used to compare "OCR on rendered ink"
// (the Linux/Docker Hub fallback path of PD-224) against the Windows ink recognizer, and to eyeball the stroke corpus.
import { createCanvas } from '@napi-rs/canvas';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(join(here, 'strokes-png'), { recursive: true });
for (const f of readdirSync(join(here, 'strokes')).filter(n => n.endsWith('.json'))) {
  const j = JSON.parse(readFileSync(join(here, 'strokes', f), 'utf8'));
  let maxX = 0, maxY = 0;
  for (const s of j.strokes) for (const p of s.points) { maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
  const W = Math.ceil(maxX + 80), H = Math.ceil(maxY + 120);
  const c = createCanvas(W, H), ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = '#111'; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  for (const s of j.strokes) {
    for (let i = 1; i < s.points.length; i++) {
      ctx.lineWidth = 2 + 3 * s.points[i].p;
      ctx.beginPath(); ctx.moveTo(s.points[i - 1].x, s.points[i - 1].y); ctx.lineTo(s.points[i].x, s.points[i].y); ctx.stroke();
    }
  }
  const name = f.replace(/\.json$/, '').replace(/^stroke-/, 'strokepng-');
  writeFileSync(join(here, 'strokes-png', name + '.png'), c.toBuffer('image/png'));
  copyFileSync(join(here, 'strokes', f.replace(/\.json$/, '.txt')), join(here, 'strokes-png', name + '.txt'));
}
console.log('rendered');
