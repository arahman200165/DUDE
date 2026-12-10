// Per-stroke state timeline from the PixelCopy probe: W = wet only (red), D = dry only (blue), B = both, N = neither (ink not visible), '.' = no ink yet
// Usage: node analyze-probe.mjs metrics.json [--json out.json]
import { readFileSync, writeFileSync } from 'node:fs';
const m = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const TH = 6; // pixels of a colour to count it as visible
const by = new Map();
for (const s of m.probeSamples) { const k = s[1]; (by.get(k) ?? by.set(k, []).get(k)).push(s); }
const rows = [];
for (const [k, arr] of [...by].sort((a, b) => a[0] - b[0])) {
  arr.sort((a, b) => a[0] - b[0]);
  const st = arr.map((s) => { const w = s[2] > TH, d = s[3] > TH; return { t: s[0], c: w && d ? 'B' : w ? 'W' : d ? 'D' : (s[4] > TH ? 'K' : '.'), jump: w && d ? Math.hypot(s[5] - s[7], s[6] - s[8]) : null }; });
  // trim: from first W to last sample before settling in D for good
  const firstW = st.findIndex((x) => x.c === 'W' || x.c === 'B');
  const lastNonD = st.map((x) => x.c).lastIndexOf('W');
  const firstD = st.findIndex((x, i) => i > firstW && (x.c === 'D'));
  let seq = ''; let prev = '';
  for (const x of st.slice(firstW)) { if (x.c !== prev) { seq += x.c; prev = x.c; } }
  // after the first W, count samples that are N/'.' (stroke invisible) before the final settle in D
  const lastD = st.length - 1 - [...st].reverse().findIndex((x) => x.c === 'D');
  const window = st.slice(firstW, lastD + 1);
  const gap = window.filter((x) => x.c === '.' || x.c === 'K').length;
  const both = window.filter((x) => x.c === 'B').length;
  const dts = window.slice(1).map((x, i) => x.t - window[i].t);
  rows.push({ stroke: k, samples: st.length, window: window.length, transitions: seq, gapSamples: gap, bothSamples: both, medianSampleMs: +(dts.sort((a, b) => a - b)[Math.floor(dts.length / 2)] ?? 0).toFixed(1), maxSampleGapMs: +Math.max(0, ...dts).toFixed(1), tFirstW: window[0]?.t, tFirstD: st.find((x) => x.c === 'D')?.t, tLastW: st.map((x) => x.c).lastIndexOf('W') >= 0 ? st[st.map((x) => x.c).lastIndexOf('W')].t : null });
}
console.table(rows);
if (process.argv.includes('--json')) writeFileSync(process.argv[process.argv.indexOf('--json') + 1], JSON.stringify(rows, null, 1));
