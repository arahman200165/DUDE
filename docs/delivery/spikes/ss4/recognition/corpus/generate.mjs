// Phase 32-SS4 Milestone 964 part A: corpus generator. Deterministic (seeded PRNG).
//   node corpus/generate.mjs
// Writes, next to each sample, a ground-truth .txt:
//   corpus/printed/printed-<font>-<pt>.png        300 DPI Letter pages, English paragraphs
//   corpus/photo/photo-*.jpg, lowres-*.png        "photographed" and low-resolution variants of printed pages
//   corpus/handwriting-img/hwimg-<font>-<n>.png   handwriting-style FONTS as a PROXY for real handwriting
//   corpus/strokes/stroke-<font>-<kind>.json      pen strokes from Hershey single-stroke fonts (public domain), with jitter
// Large generated images are git-ignored; the generator, ground truth, stroke JSON and fonts are committed.
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = (...p) => join(here, ...p);
for (const d of ['printed', 'photo', 'handwriting-img', 'strokes']) mkdirSync(out(d), { recursive: true });

// ---------------------------------------------------------------- seeded PRNG
let seed = 0x9e3779b9;
const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; };
const gauss = () => { let u = 0, v = 0; while (!u) u = rnd(); while (!v) v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };

// ---------------------------------------------------------------- original English text (no third-party prose)
const PARAGRAPHS = [
  'The quarterly review meeting has been moved to Thursday afternoon because the finance team needs two more days to reconcile the vendor invoices. Please bring the updated forecast, the list of open risks and any questions about the new travel policy. Lunch will be provided at 12:30 in the small conference room.',
  'To reset the router, hold the small button on the back for ten seconds until the front light blinks amber. Wait about two minutes while it restarts, then connect to the network named HomeLab-5G using the password printed on the label. If the light stays red after three attempts, call support and quote the serial number 48213-77.',
  'Our garden produced far more tomatoes than we could eat this summer, so we gave baskets to the neighbours and made six jars of sauce. The cucumbers did poorly because of the heat in July, but the beans and the herbs were excellent. Next spring we plan to add a second raised bed near the fence.',
  'Version 2.4.1 fixes a crash that occurred when a note contained more than 500 attachments. It also improves search speed by roughly 30 percent on large libraries and removes the old export dialog. Users who upgrade from 1.x should back up their data first, because the file format changed in 2.0.',
  'A good field notebook records the date, the place and the weather before anything else. Sketches are welcome, but the written description matters more: what was seen, how many, and what happened next. Years later those plain facts are far more useful than a clever drawing or a half remembered story.',
  'Shipping to addresses outside the European Union usually takes between seven and fourteen working days. Customs fees are paid by the recipient. If a parcel has not arrived after twenty one days, email the order number and a photo of the receipt to the help desk, and a replacement will be sent free of charge.',
];
const HW_TEXTS = [
  'Buy milk, eggs and two loaves of bread. Call Sam about the meeting on Friday at 3 pm.',
  'The quick brown fox jumps over the lazy dog while seven small birds sing in the old oak tree.',
  'Remember to send the invoice by Monday and book a table for six at the Italian place downtown.',
  'Idea: a notebook that finds every word I write and lets me search it later on any device.',
];
const WORDS_LINE = ['green apple table window planet silver river basket'];
const SENTENCES = [
  'Meet me at the station at noon',
  'Please send the report to Alice tomorrow morning',
  'The weather today is cold and windy with some rain',
];
const MULTI = [
  'Shopping list for the weekend\nmilk and fresh bread\ntwo apples and a lemon\ncall the dentist on Monday',
];

const gt = (path, text) => writeFileSync(path, text.replace(/\s+/g, ' ').trim() + '\n');

// ---------------------------------------------------------------- printed pages
const WIN = 'C:/Windows/Fonts/';
const PRINT_FONTS = [
  { id: 'arial', file: WIN + 'arial.ttf', family: 'ArialSpike' },
  { id: 'times', file: WIN + 'times.ttf', family: 'TimesSpike' },
  { id: 'georgia', file: WIN + 'georgia.ttf', family: 'GeorgiaSpike' },
  { id: 'calibri', file: WIN + 'calibri.ttf', family: 'CalibriSpike' },
  { id: 'verdana', file: WIN + 'verdana.ttf', family: 'VerdanaSpike' },
  { id: 'courier', file: WIN + 'cour.ttf', family: 'CourierSpike' },
];
for (const f of PRINT_FONTS) GlobalFonts.registerFromPath(f.file, f.family);

const DPI = 300;
const pxPerPt = DPI / 72;
function wrap(ctx, text, maxW) {
  const lines = [];
  let line = '';
  for (const w of text.split(/\s+/)) {
    const t = line ? line + ' ' + w : w;
    if (ctx.measureText(t).width > maxW && line) { lines.push(line); line = w; } else line = t;
  }
  if (line) lines.push(line);
  return lines;
}
function renderPrinted(font, pt, paragraphs) {
  const W = Math.round(8.5 * DPI), H = Math.round(11 * DPI);
  const c = createCanvas(W, H);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#111';
  const px = pt * pxPerPt;
  ctx.font = `${px}px ${font.family}`;
  ctx.textBaseline = 'alphabetic';
  const margin = Math.round(1 * DPI);
  let y = margin + px;
  for (const p of paragraphs) {
    for (const l of wrap(ctx, p, W - 2 * margin)) { ctx.fillText(l, margin, y); y += px * 1.35; }
    y += px * 0.8;
  }
  return c;
}
const printedPages = [];
const printedSpecs = [
  ['arial', 11, [0, 1]], ['times', 11, [2, 3]], ['georgia', 14, [4, 5]],
  ['calibri', 9, [0, 2]], ['verdana', 11, [1, 4]], ['courier', 10, [3, 5]],
];
for (const [id, pt, idx] of printedSpecs) {
  const font = PRINT_FONTS.find(f => f.id === id);
  const paras = idx.map(i => PARAGRAPHS[i]);
  const c = renderPrinted(font, pt, paras);
  const name = `printed-${id}-${pt}pt`;
  writeFileSync(out('printed', name + '.png'), c.toBuffer('image/png'));
  gt(out('printed', name + '.txt'), paras.join(' '));
  printedPages.push({ name, canvas: c, paras });
}

// ---------------------------------------------------------------- photographed / low-res variants
function solveHomography(src, dst) { // maps src[i] -> dst[i]; returns 3x3 as 9 array
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  const n = 8;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
    for (let r = i + 1; r < n; r++) {
      const f = A[r][i] / A[i][i];
      for (let k = i; k < n; k++) A[r][k] -= f * A[i][k];
      b[r] -= f * b[i];
    }
  }
  const h = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let k = i + 1; k < n; k++) s -= A[i][k] * h[k];
    h[i] = s / A[i][i];
  }
  return [...h, 1];
}
function invert3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}
function boxBlur(data, w, h, r) { // RGBA, 3 passes of a horizontal+vertical box blur ~ gaussian
  if (r < 1) return;
  const tmp = new Uint8ClampedArray(data.length);
  const pass = (src, dst, horiz) => {
    const len = horiz ? w : h, lines = horiz ? h : w;
    for (let l = 0; l < lines; l++) {
      for (let ch = 0; ch < 3; ch++) {
        let acc = 0;
        const idx = (k) => horiz ? (l * w + Math.min(len - 1, Math.max(0, k))) * 4 + ch : (Math.min(len - 1, Math.max(0, k)) * w + l) * 4 + ch;
        for (let k = -r; k <= r; k++) acc += src[idx(k)];
        for (let k = 0; k < len; k++) {
          dst[(horiz ? (l * w + k) : (k * w + l)) * 4 + ch] = acc / (2 * r + 1);
          acc += src[idx(k + r + 1)] - src[idx(k - r)];
        }
      }
    }
  };
  for (let n = 0; n < 3; n++) { pass(data, tmp, true); pass(tmp, data, false); }
}
// opts: scale (page px scale), rot (deg), persp (0..1 corner jitter fraction), blur (box radius px), light (0..1), noise (sigma), jpeg quality
function photographize(srcCanvas, o) {
  const sw = srcCanvas.width, sh = srcCanvas.height;
  const W = Math.round(sw * o.scale), H = Math.round(sh * o.scale);
  const pad = Math.round(Math.min(W, H) * 0.06);
  const OW = W + 2 * pad, OH = H + 2 * pad;
  const srcData = srcCanvas.getContext('2d').getImageData(0, 0, sw, sh).data;
  // destination quad: page rectangle rotated about its centre, then corner jitter
  const th = (o.rot * Math.PI) / 180, cx = OW / 2, cy = OH / 2;
  const corners = [[-W / 2, -H / 2], [W / 2, -H / 2], [W / 2, H / 2], [-W / 2, H / 2]];
  const jit = o.persp * Math.min(W, H) * 0.06;
  const jv = [[1, 0.6], [-0.7, 1], [-1, -0.5], [0.5, -1]];
  const dst = corners.map(([x, y], i) => [cx + x * Math.cos(th) - y * Math.sin(th) + jv[i][0] * jit, cy + x * Math.sin(th) + y * Math.cos(th) + jv[i][1] * jit]);
  const Hm = solveHomography([[0, 0], [sw, 0], [sw, sh], [0, sh]], dst);
  const Hi = invert3(Hm);
  const outC = createCanvas(OW, OH);
  const octx = outC.getContext('2d');
  const img = octx.createImageData(OW, OH);
  const d = img.data;
  const desk = [92, 84, 76];
  for (let y = 0; y < OH; y++) {
    for (let x = 0; x < OW; x++) {
      const wq = Hi[6] * x + Hi[7] * y + Hi[8];
      const u = (Hi[0] * x + Hi[1] * y + Hi[2]) / wq, v = (Hi[3] * x + Hi[4] * y + Hi[5]) / wq;
      const o4 = (y * OW + x) * 4;
      if (u < 0 || v < 0 || u >= sw - 1 || v >= sh - 1) { d[o4] = desk[0]; d[o4 + 1] = desk[1]; d[o4 + 2] = desk[2]; d[o4 + 3] = 255; continue; }
      // area-ish sampling: average 2x2 taps for downscale quality
      const step = 1 / o.scale * 0.5;
      let r = 0, g = 0, b = 0;
      for (const [dx, dy] of [[-step, -step], [step, -step], [-step, step], [step, step]]) {
        const uu = Math.min(sw - 1, Math.max(0, Math.round(u + dx))), vv = Math.min(sh - 1, Math.max(0, Math.round(v + dy)));
        const s = (vv * sw + uu) * 4; r += srcData[s]; g += srcData[s + 1]; b += srcData[s + 2];
      }
      d[o4] = r / 4; d[o4 + 1] = g / 4; d[o4 + 2] = b / 4; d[o4 + 3] = 255;
    }
  }
  boxBlur(d, OW, OH, o.blur);
  // uneven lighting: linear gradient + vignette + a soft shadow band
  const gx = rnd() * 2 - 1, gy = rnd() * 2 - 1;
  const bandPos = 0.25 + rnd() * 0.5;
  for (let y = 0; y < OH; y++) {
    for (let x = 0; x < OW; x++) {
      const nx = x / OW - 0.5, ny = y / OH - 0.5;
      let k = 1 - o.light * (0.35 * (nx * gx + ny * gy + 0.5) + 0.5 * (nx * nx + ny * ny));
      const bd = (y / OH - bandPos) / 0.08;
      k -= o.light * 0.25 * Math.exp(-bd * bd);
      const o4 = (y * OW + x) * 4;
      const n = o.noise ? gauss() * o.noise : 0;
      d[o4] = d[o4] * k + n; d[o4 + 1] = d[o4 + 1] * k + n; d[o4 + 2] = d[o4 + 2] * k + n * 0.9;
    }
  }
  octx.putImageData(img, 0, 0);
  return outC;
}
const photoSpecs = [
  { name: 'photo-a-mild', page: 0, o: { scale: 0.62, rot: 3, persp: 0.4, blur: 1, light: 0.35, noise: 5 }, q: 70 },
  { name: 'photo-b-moderate', page: 1, o: { scale: 0.58, rot: -5, persp: 0.9, blur: 1, light: 0.55, noise: 8 }, q: 55 },
  { name: 'photo-c-rough', page: 2, o: { scale: 0.5, rot: 2, persp: 1.0, blur: 2, light: 0.7, noise: 12 }, q: 35 },
  { name: 'photo-d-skew5', page: 3, o: { scale: 0.62, rot: 5, persp: 0.2, blur: 1, light: 0.4, noise: 6 }, q: 60 },
];
for (const s of photoSpecs) {
  const pg = printedPages[s.page];
  const c = photographize(pg.canvas, s.o);
  writeFileSync(out('photo', s.name + '.jpg'), c.toBuffer('image/jpeg', s.q));
  gt(out('photo', s.name + '.txt'), pg.paras.join(' '));
}
// low-res: plain downsample of a printed page to 150 / 100 / 72 DPI-equivalent, PNG
for (const [dpi, page] of [[150, 0], [100, 1], [72, 2]]) {
  const pg = printedPages[page];
  const k = dpi / DPI;
  const c = createCanvas(Math.round(pg.canvas.width * k), Math.round(pg.canvas.height * k));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(pg.canvas, 0, 0, c.width, c.height);
  const name = `lowres-${dpi}dpi-${printedSpecs[page][0]}`;
  writeFileSync(out('photo', name + '.png'), c.toBuffer('image/png'));
  gt(out('photo', name + '.txt'), pg.paras.join(' '));
}

// ---------------------------------------------------------------- handwriting-style fonts (PROXY for handwriting)
const HW_FONTS = [
  { id: 'caveat', file: out('fonts/Caveat-wght.ttf'), family: 'CaveatSpike', px: 96 },
  { id: 'indieflower', file: out('fonts/IndieFlower-Regular.ttf'), family: 'IndieFlowerSpike', px: 84 },
  { id: 'homemadeapple', file: out('fonts/HomemadeApple-Regular.ttf'), family: 'HomemadeAppleSpike', px: 62 },
];
for (const f of HW_FONTS) {
  if (!existsSync(f.file)) throw new Error('missing font ' + f.file);
  GlobalFonts.registerFromPath(f.file, f.family);
}
HW_FONTS.forEach(f => {
  [0, 1, 2].forEach(n => {
    const text = HW_TEXTS[(n + HW_FONTS.indexOf(f)) % HW_TEXTS.length];
    const W = 2000;
    const c0 = createCanvas(W, 200);
    const m = c0.getContext('2d'); m.font = `${f.px}px ${f.family}`;
    // word wrap with a little per-word baseline/rotation jitter, like hand-placed words
    const lines = wrap(m, text, W - 200);
    const lh = f.px * 1.5;
    const H = Math.round(lines.length * lh + 260);
    const c = createCanvas(W, H), ctx = c.getContext('2d');
    ctx.fillStyle = n === 2 ? '#f1eedf' : '#ffffff'; ctx.fillRect(0, 0, W, H);
    if (n === 1) { ctx.strokeStyle = '#b9cbe6'; ctx.lineWidth = 3; for (let y = 130 + lh; y < H; y += lh) { ctx.beginPath(); ctx.moveTo(60, y); ctx.lineTo(W - 60, y); ctx.stroke(); } }
    ctx.font = `${f.px}px ${f.family}`;
    ctx.fillStyle = n === 2 ? '#1a2a6c' : '#1c1c1c'; // blue-black ink on cream for n=2
    lines.forEach((l, li) => {
      let x = 100; const y = 130 + li * lh + f.px * 0.9;
      for (const w of l.split(' ')) {
        ctx.save();
        ctx.translate(x, y + gauss() * 3);
        ctx.rotate((gauss() * 1.2 * Math.PI) / 180);
        ctx.fillText(w, 0, 0);
        ctx.restore();
        x += ctx.measureText(w + ' ').width;
      }
    });
    const name = `hwimg-${f.id}-${n + 1}`;
    writeFileSync(out('handwriting-img', name + '.png'), c.toBuffer('image/png'));
    gt(out('handwriting-img', name + '.txt'), text);
  });
});

// ---------------------------------------------------------------- stroke handwriting from Hershey single-stroke fonts
const hershey = JSON.parse(readFileSync(out('fonts/hershey-subset.json'), 'utf8'));
function parseGlyph(font, ch) {
  if (ch === ' ') return { adv: 12, paths: [] };
  const g = font.chars[ch.charCodeAt(0) - 33];
  if (!g) return { adv: 12, paths: [] };
  const paths = [];
  for (const seg of g.d.split('M').filter(Boolean)) {
    const nums = seg.replace(/L/g, ' ').trim().split(/[\s,]+/).map(Number);
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
    if (pts.length) paths.push(pts);
  }
  return { adv: g.o * 2, paths }; // the JSON "o" is a half-advance (glyph x extent is about 2*o)
}
// Catmull-Rom-ish smoothing then arc-length resampling at a variable pen speed.
function smooth(pts) {
  if (pts.length < 3) return pts;
  const r = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    for (let t = 0.25; t <= 1; t += 0.25) {
      const t2 = t * t, t3 = t2 * t;
      r.push([0, 1].map(k => 0.5 * ((2 * p1[k]) + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3)));
    }
  }
  return r;
}
function strokeFromPath(pts, startMs, scale, hz = 133) {
  const sm = smooth(pts);
  const cum = [0];
  for (let i = 1; i < sm.length; i++) cum.push(cum[i - 1] + Math.hypot(sm[i][0] - sm[i - 1][0], sm[i][1] - sm[i - 1][1]));
  const total = cum[cum.length - 1];
  const speed = (120 + rnd() * 80) * 1; // px/s on screen after scale
  const durMs = Math.max(60, (total * scale / speed) * 1000);
  const n = Math.max(4, Math.round(durMs / (1000 / hz)));
  const points = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const u = i / (n - 1);
    const e = u * u * (3 - 2 * u) * 0.5 + u * 0.5; // slow start/end
    const s = e * total;
    while (j < cum.length - 2 && cum[j + 1] < s) j++;
    const seg = cum[j + 1] - cum[j] || 1, f = Math.min(1, Math.max(0, (s - cum[j]) / seg));
    const x = sm[j][0] + (sm[j + 1][0] - sm[j][0]) * f, y = sm[j][1] + (sm[j + 1][1] - sm[j][1]) * f;
    const pressure = Math.min(1, Math.max(0.05, 0.25 + 0.55 * Math.sin(Math.PI * u) + gauss() * 0.04));
    points.push({ x, y, p: pressure, t: startMs + u * durMs });
  }
  return { points, endMs: startMs + durMs };
}
function renderStrokes(fontKey, text, scale, joined) {
  const font = hershey[fontKey];
  const lines = text.split('\n');
  const strokes = [];
  let tMs = 0;
  const lineH = 40 * scale;
  lines.forEach((line, li) => {
    let x = 60;
    const base = 80 + li * lineH * 1.4;
    const words = line.split(' ');
    const lineSlant = (gauss() * 1.5 * Math.PI) / 180;
    words.forEach((word, wi) => {
      let carry = null; // current joined stroke path in page coords
      const flush = () => { if (carry && carry.length > 1) { const s = strokeFromPath(carry, tMs + 120 + rnd() * 100, 1); tMs = s.endMs; strokes.push(s.points); } carry = null; };
      for (const ch of word) {
        const g = parseGlyph(font, ch);
        const jx = gauss() * 0.6 * scale, jy = gauss() * 0.8 * scale, rot = gauss() * 0.04;
        g.paths.forEach((p, pi) => {
          const pagePts = p.map(([gx, gy]) => {
            const rx = gx * Math.cos(rot) - gy * Math.sin(rot), ry = gx * Math.sin(rot) + gy * Math.cos(rot);
            return [x + rx * scale + jx + gauss() * 0.35 * scale / 3 , base + ry * scale + jy + gauss() * 0.35 * scale / 3 + x * lineSlant];
          });
          if (joined && pi === 0) { carry = carry ? carry.concat(pagePts) : pagePts; }
          else { if (!joined || pi > 0) { const keep = carry; carry = null; if (keep && keep.length > 1) { const s = strokeFromPath(keep, tMs + 120, 1); tMs = s.endMs; strokes.push(s.points); } } const s = strokeFromPath(pagePts, tMs + 150 + rnd() * 120, 1); tMs = s.endMs; strokes.push(s.points); }
        });
        x += g.adv * scale;
      }
      flush();
      x += 12 * scale;
    });
  });
  // pen-lift gaps: strokeFromPath start times already include pauses; scale coords were applied above
  return strokes;
}
const STROKE_FONTS = [['scripts', true, 3.0], ['scriptc', true, 3.0], ['cursive', true, 3.0], ['futural', false, 3.0]];
for (const [key, joined, scale] of STROKE_FONTS) {
  const sets = [
    ['words', WORDS_LINE[0]],
    ['sentence', SENTENCES[STROKE_FONTS.findIndex(s => s[0] === key) % SENTENCES.length]],
    ['multiline', MULTI[0]],
  ];
  for (const [kind, text] of sets) {
    const strokes = renderStrokes(key, text, scale, joined);
    const name = `stroke-${key}-${kind}`;
    writeFileSync(out('strokes', name + '.json'), JSON.stringify({
      id: name, unit: 'px', source: `Hershey ${key} (public domain single-stroke font) with jitter; PROXY for real pen input`, hz: 133,
      strokes: strokes.map(points => ({ points: points.map(p => ({ x: +p.x.toFixed(2), y: +p.y.toFixed(2), p: +p.p.toFixed(3), t: +p.t.toFixed(1) })) })),
    }));
    gt(out('strokes', name + '.txt'), text);
  }
}
console.log('corpus generated under', here);
