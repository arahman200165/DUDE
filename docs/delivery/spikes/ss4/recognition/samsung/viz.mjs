// node samsung/viz.mjs <strokes.json> <out.png> : draws recovered strokes (different colours per stroke, dots at starts)
import { createCanvas } from '@napi-rs/canvas'; import { readFileSync, writeFileSync } from 'node:fs';
const j = JSON.parse(readFileSync(process.argv[2], 'utf8')); let mx = 0, my = 0; for (const s of j.strokes) for (const p of s.points) { mx = Math.max(mx, p.x); my = Math.max(my, p.y); }
const sc = +(process.argv[4] || 1); const c = createCanvas(Math.ceil((mx + 40) * sc), Math.ceil((my + 40) * sc)), g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.scale(sc, sc);
j.strokes.forEach((s, i) => { g.strokeStyle = `hsl(${(i * 47) % 360} 80% 40%)`; g.lineWidth = 1.5; g.beginPath(); s.points.forEach((p, k) => k ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)); g.stroke(); g.fillStyle = '#000'; g.fillRect(s.points[0].x - 2, s.points[0].y - 2, 4, 4); });
writeFileSync(process.argv[3], c.toBuffer('image/png'));
