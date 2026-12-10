// Frame-accurate handoff analysis of a screenrecord video (every frame the display composited, with its presentation time).
// red (#e00000) = androidx.ink wet stroke, blue (#0000e0) = the page's dry stroke. Per stroke it classifies each frame in the stroke's box:
//   W wet only, D dry only, B both visible, N neither (the stroke has vanished), and reports gap frames (N between W and D), double frames (B) and the W->D transition.
// Usage: node analyze-video.mjs pulled/<name>.mp4 pulled/<name>.json [--json out.json]   (needs docker + linuxserver/ffmpeg; the crop assumes dpr 3, rect px (30,536), video 672x1496)
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, basename, resolve } from 'node:path';
const [video, metricsPath] = process.argv.slice(2);
const m = JSON.parse(readFileSync(metricsPath, 'utf8'));
const replay = JSON.parse(readFileSync(resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '.tmp/replay.json'), 'utf8')).strokes;
const dir = resolve(video, '..');
const pts = readFileSync(resolve(dir, basename(video, '.mp4') + '.pts.txt'), 'utf8').trim().split('\n').map(Number);
const CX = 14, CY = 267, CW = 512, CH = 842, FS = CW * CH * 3;
const boxes = replay.slice(0, m.strokesReplayed).map((s) => {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (let i = 0; i < s.pts.length; i += 6) { x0 = Math.min(x0, s.pts[i]); x1 = Math.max(x1, s.pts[i]); y0 = Math.min(y0, s.pts[i + 1]); y1 = Math.max(y1, s.pts[i + 1]); }
  const f = (cx, cy) => [(30 + cx * 3) / 2 - CX, (536 + cy * 3) / 2 - CY];
  const [a, b] = f(x0, y0), [c, d] = f(x1, y1);
  return { x0: Math.max(0, Math.floor(a - 8)), y0: Math.max(0, Math.floor(b - 8)), x1: Math.min(CW - 1, Math.ceil(c + 8)), y1: Math.min(CH - 1, Math.ceil(d + 8)) };
});
const TH = 5;
const frames = []; // per frame: per stroke {r,b}
const ff = spawn('docker', ['run', '--rm', '-i', '-v', `${resolve(dir).replace(/^\/([a-z])\//, (_, d) => d.toUpperCase() + ':/')}:/w`, '--entrypoint', 'ffmpeg', 'linuxserver/ffmpeg:latest', '-v', 'error', '-i', `/w/${basename(video)}`, '-fps_mode', 'passthrough', '-vf', `crop=${CW}:${CH}:${CX}:${CY}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { stdio: ['ignore', 'pipe', 'inherit'] });
let buf = Buffer.alloc(0);
ff.stdout.on('data', (d) => { buf = Buffer.concat([buf, d]); while (buf.length >= FS) { classify(buf.subarray(0, FS)); buf = buf.subarray(FS); } });
function classify(px) {
  const row = boxes.map((b) => {
    let r = 0, bl = 0;
    for (let y = b.y0; y <= b.y1; y++) for (let x = b.x0; x <= b.x1; x++) { const i = (y * CW + x) * 3; const R = px[i], G = px[i + 1], B = px[i + 2]; if (R > 140 && G < 110 && B < 110) r++; else if (B > 140 && R < 110 && G < 110) bl++; }
    return { r, b: bl };
  });
  frames.push(row);
}
ff.on('close', () => {
  const rows = [];
  boxes.forEach((_, i) => {
    const st = frames.map((f, k) => ({ k, t: pts[k], c: f[i].r > TH && f[i].b > TH ? 'B' : f[i].r > TH ? 'W' : f[i].b > TH ? 'D' : '.', r: f[i].r, b: f[i].b }));
    const firstW = st.findIndex((x) => x.c === 'W' || x.c === 'B');
    if (firstW < 0) { rows.push({ stroke: i, note: 'wet never seen' }); return; }
    const firstD = st.findIndex((x, k) => k >= firstW && x.c === 'D');
    const lastW = st.map((x) => x.c).lastIndexOf('W');
    const seq = []; let prev = '';
    for (const x of st.slice(firstW, firstD + 3)) { if (x.c !== prev) { seq.push(x.c); prev = x.c; } }
    const between = st.slice(lastW + 1, firstD);
    const winf = st.slice(firstW, firstD + 1);
    const redMax = Math.max(...st.map((x) => x.r)), blueMax = Math.max(...st.map((x) => x.b));
    rows.push({ stroke: i, sequence: seq.join(''), frames: winf.length, wetFrames: winf.filter((x) => x.c === 'W').length, bothFrames: winf.filter((x) => x.c === 'B').length, gapFrames: between.filter((x) => x.c === '.').length, wetToDryMs: firstD >= 0 ? +((st[firstD].t - st[lastW].t) * 1000).toFixed(0) : null, lastWetT: st[lastW].t, firstDryT: firstD >= 0 ? st[firstD].t : null, redMaxPx: redMax, blueMaxPx: blueMax });
  });
  console.log('frames', frames.length); if (process.env.DUMP) for (const i of process.env.DUMP.split(',').map(Number)) console.log('stroke', i, frames.map((f, k) => [k, pts[k].toFixed(3), f[i].r, f[i].b]).filter((x) => x[2] + x[3] > 0).map((x) => x.join(':')).join(' '));
  console.table(rows);
  const ok = rows.filter((r) => r.sequence);
  const sum = { frames: frames.length, strokes: rows.length, strokesWithWet: ok.length, gapStrokes: ok.filter((r) => r.gapFrames > 0).length, gapFramesTotal: ok.reduce((a, r) => a + r.gapFrames, 0), bothFramesTotal: ok.reduce((a, r) => a + r.bothFrames, 0), directWtoD: ok.filter((r) => r.sequence === 'WD').length, sequences: Object.fromEntries([...new Set(ok.map((r) => r.sequence))].map((s) => [s, ok.filter((r) => r.sequence === s).length])), wetToDryMs: ok.map((r) => r.wetToDryMs) };
  console.log(JSON.stringify(sum));
  if (process.argv.includes('--json')) writeFileSync(process.argv[process.argv.indexOf('--json') + 1], JSON.stringify({ summary: sum, rows }, null, 1));
});
