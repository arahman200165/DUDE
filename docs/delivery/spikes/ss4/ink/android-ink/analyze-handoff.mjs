// Joins the in-app timeline (pen down/up, page receive/paint/ack, wet removal) with the PixelCopy probe (red = wet, blue = dry) per stroke.
// Usage: node analyze-handoff.mjs pulled/<run>.json [skipFirst=3] [--json out.json]
import { readFileSync, writeFileSync } from 'node:fs';
const m = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const skip = Number(process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : 3);
const TH = 6;
const rel = (e) => e - m.epochAtT0;
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))].toFixed(1); };
const rows = [];
m.strokes.forEach((s, i) => {
  if (i < skip) return;
  const down = rel(m.downEpochs[i]), up = rel(s.up), painted = rel(s.pagePainted), removeAt = rel(s.removeCalled);
  const samp = m.probeSamples.filter((x) => x[1] === i).sort((a, b) => a[0] - b[0]).map((x) => ({ t: x[0], c: x[2] > TH && x[3] > TH ? 'B' : x[2] > TH ? 'W' : x[3] > TH ? 'D' : '.', cr: [x[5], x[6]], cb: [x[7], x[8]] }));
  const duringPen = samp.filter((x) => x.t >= down && x.t <= up);
  const wetDuring = duringPen.filter((x) => x.c === 'W' || x.c === 'B').length;
  const afterUp = samp.filter((x) => x.t > up);
  const lastW = Math.max(-1, ...samp.map((x, k) => (x.c === 'W' || x.c === 'B' ? k : -1)));
  const firstDafter = samp.findIndex((x, k) => k > lastW && x.c === 'D');
  const firstDAny = samp.findIndex((x) => x.c === 'D' || x.c === 'B');
  // frames between the last wet-only sample and the first dry-only sample in which neither is visible
  const between = lastW >= 0 && firstDafter > lastW ? samp.slice(lastW + 1, firstDafter) : [];
  const gapSamples = between.filter((x) => x.c === '.').length;
  const bothSamples = samp.filter((x) => x.c === 'B').length;
  const gapMs = between.length ? between[between.length - 1].t - between[0].t : 0;
  const tLastW = lastW >= 0 ? samp[lastW].t : null, tFirstD = firstDafter >= 0 ? samp[firstDafter].t : null;
  rows.push({ stroke: i, points: s.points, wetSamplesDuringPen: wetDuring, penSamples: duringPen.length, upToDryPaintedMs: +(painted - up).toFixed(0), upToWetGoneMs: tLastW === null ? null : +(tLastW - up).toFixed(0), upToDryVisibleMs: tFirstD === null ? null : +(tFirstD - up).toFixed(0), wetOverlapsDry: bothSamples, gapSamples, gapMs: +gapMs.toFixed(0), tLastW_to_tFirstD: tLastW !== null && tFirstD !== null ? +(tFirstD - tLastW).toFixed(0) : null, removeAfterPaintedMs: +(removeAt - painted).toFixed(0), postUpSamples: afterUp.length });
});
console.table(rows);
const col = (k) => rows.map((r) => r[k]).filter((v) => v !== null && Number.isFinite(v));
const sum = {
  strokes: rows.length, withWetSeenDuringPen: rows.filter((r) => r.wetSamplesDuringPen > 0).length,
  upToDryPainted: { p50: pct(col('upToDryPaintedMs'), 50), p95: pct(col('upToDryPaintedMs'), 95), max: Math.max(...col('upToDryPaintedMs')) },
  upToDryVisible: { p50: pct(col('upToDryVisibleMs'), 50), p95: pct(col('upToDryVisibleMs'), 95), max: Math.max(...col('upToDryVisibleMs')) },
  gapStrokes: rows.filter((r) => r.gapSamples > 0).length, gapSamplesTotal: col('gapSamples').reduce((a, b) => a + b, 0), maxGapMs: Math.max(...col('gapMs')),
  bothSamplesTotal: col('wetOverlapsDry').reduce((a, b) => a + b, 0), strokesWithBoth: rows.filter((r) => r.wetOverlapsDry > 0).length,
  medianSampleSpacingMs: pct(m.probeSamples.slice(1).map((x, k) => x[0] - m.probeSamples[k][0]).filter((d) => d > 0 && d < 100), 50), probeStats: m.probeStats, host: m.host,
};
console.log(JSON.stringify(sum));
if (process.argv.includes('--json')) writeFileSync(process.argv[process.argv.indexOf('--json') + 1], JSON.stringify({ summary: sum, rows }, null, 1));
