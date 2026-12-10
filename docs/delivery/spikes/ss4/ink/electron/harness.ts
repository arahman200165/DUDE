/**
 * Pen input and wet-stroke latency harness (32-SS4 Milestone 963, part B, proof 1).
 * Runs in Electron (driven by main.cjs over CDP) or in any Chromium browser by opening pen-latency.html with a real pen.
 *
 *   - a transparent `desynchronized` 2D canvas for the wet stroke, a normal canvas under it for dry strokes
 *   - Pointer Events with getCoalescedEvents() (fidelity) and getPredictedEvents() (perceived latency)
 *   - pressure, tiltX/tiltY, twist, tangentialPressure, buttons recorded per event
 *   - the wet stroke is tessellated by the part-A TypeScript renderer (src/brush-ts.ts) every frame
 *   - software latency: event.timeStamp -> handler, -> next rAF start, -> end of the draw call
 */
import { tessellateTs } from '../src/brush-ts.ts';
import type { InkPoint, Stroke } from '../src/types.ts';

type Dense = 'none' | 'bitmap' | 'redraw' | 'dom';
type DrawMode = 'raf' | 'immediate';
interface Opts { draw: DrawMode; dense: Dense; predicted: boolean; ink: boolean; busy: number; idleRaf: boolean }

const q = new URLSearchParams(location.search);
const opts: Opts = { draw: (q.get('draw') as DrawMode) || 'raf', dense: (q.get('dense') as Dense) || 'none', predicted: q.get('predicted') !== '0', ink: q.get('ink') === '1', busy: Number(q.get('busy') || 0), idleRaf: q.get('idleRaf') === '1' };
const desync = q.get('desync') !== '0';
const auto = q.get('auto') === '1';

const W = 820, H = 700;
const dpr = window.devicePixelRatio || 1;
const $ = (id: string) => document.getElementById(id)!;

function mkCanvas(id: string, attrs: CanvasRenderingContext2DSettings) {
  const c = $(id) as HTMLCanvasElement;
  c.width = Math.round(W * dpr); c.height = Math.round(H * dpr);
  c.style.width = W + 'px'; c.style.height = H + 'px';
  const ctx = c.getContext('2d', attrs)!;
  ctx.scale(dpr, dpr);
  return { c, ctx };
}
const dry = mkCanvas('dry', { alpha: false });
const wet = mkCanvas('wet', { alpha: true, desynchronized: desync });
const wetAttrs = wet.ctx.getContextAttributes() as CanvasRenderingContext2DSettings;
dry.ctx.fillStyle = '#ffffff'; dry.ctx.fillRect(0, 0, W, H);

// ---- state ----
interface Rec { t: number; pressure: number; tiltX: number; tiltY: number; twist: number; tangential: number; buttons: number; button: number; type: string; pointerType: string; x: number; y: number }
const stats = {
  received: [] as Rec[], // every pointermove incl. coalesced children, in order
  perMove: [] as { co: number; pr: number; lag: number }[], // coalesced count, predicted count, handler lag
  evToHandler: [] as number[], evToRaf: [] as number[], evToDrawDone: [] as number[],
  drawMs: [] as number[], frameDt: [] as number[], strokeFrameDt: [] as number[],
  frameDtIdx: [[], [], [], [], []] as number[][], strokes: 0, downs: 0, ups: 0, cancels: 0, hovers: 0, firstEventTs: 0,
  tessMs: [] as number[],
};
let cur: Stroke | null = null;
let curT0 = 0;
let pendingEventTs = 0; // timeStamp of the newest event not yet drawn
let rafQueued = false;
let lastFrame = 0;
let predictedTail: InkPoint[] = [];
const dryCache: { path: Path2D; color: string }[] = [];

const tiltOf = (tx: number, ty: number) => {
  const a = Math.tan((tx * Math.PI) / 180), b = Math.tan((ty * Math.PI) / 180);
  return { tilt: Math.atan(Math.hypot(a, b)), orientation: (Math.atan2(b, a) + 2 * Math.PI) % (2 * Math.PI) };
};
function toPoint(e: PointerEvent): InkPoint {
  const r = wet.c.getBoundingClientRect();
  const { tilt, orientation } = tiltOf(e.tiltX, e.tiltY);
  return { x: e.clientX - r.left, y: e.clientY - r.top, t: Math.max(0, Math.round(e.timeStamp - curT0)), pressure: e.pressure || 0.01, tilt, orientation };
}
function pathOf(outlines: [number, number][][]) {
  const p = new Path2D();
  for (const poly of outlines) {
    if (poly.length < 3) continue;
    p.moveTo(poly[0]![0], poly[0]![1]);
    for (let i = 1; i < poly.length; i++) p.lineTo(poly[i]![0], poly[i]![1]);
    p.closePath();
  }
  return p;
}
const brushOf = (): Pick<Stroke, 'brush' | 'size' | 'points'> => ({ brush: 'pressure-pen', size: 2.4, points: [] });

// ---- wet drawing ----
function drawWet(frameStart: number) {
  const t0 = performance.now();
  wet.ctx.clearRect(0, 0, W, H);
  if (opts.dense === 'redraw') { drawDenseDry(); }
  if (cur && cur.points.length) {
    const s = { ...brushOf(), points: predictedTail.length ? cur.points.concat(predictedTail) : cur.points };
    const t1 = performance.now();
    const { outlines } = tessellateTs(s);
    stats.tessMs.push(performance.now() - t1);
    wet.ctx.fillStyle = '#101010';
    wet.ctx.fill(pathOf(outlines as [number, number][][]), 'nonzero');
  }
  const done = performance.now();
  stats.drawMs.push(done - t0);
  if (pendingEventTs) {
    stats.evToRaf.push(frameStart - pendingEventTs);
    stats.evToDrawDone.push(done - pendingEventTs);
    pendingEventTs = 0;
  }
}
let frameIdx = 0;
function frame(ts: number) {
  rafQueued = false;
  if (lastFrame) { const dt = ts - lastFrame; stats.frameDt.push(dt); if (cur) { stats.strokeFrameDt.push(dt); if (frameIdx < 5) stats.frameDtIdx[frameIdx]!.push(dt); } frameIdx++; } else frameIdx = 0;
  lastFrame = ts;
  if (opts.busy) { const e = performance.now() + opts.busy; while (performance.now() < e) { /* simulated heavy main-thread work */ } }
  if (opts.draw === 'raf' && (cur || pendingEventTs)) drawWet(performance.now());
  if (cur || opts.idleRaf) { rafQueued = true; requestAnimationFrame(frame); }
}
function ensureRaf() { if (!rafQueued) { rafQueued = true; requestAnimationFrame(frame); } }

// ---- dense page scenarios ----
let denseDry: { path: Path2D; color: string }[] = [];
function seeded(seed: number) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }
function buildDense() {
  // ~1,500 strokes / ~53,000 points like the part-A dense page, deterministic
  const r = seeded(20261210);
  const out: { path: Path2D; color: string }[] = [];
  for (let i = 0; i < 1525; i++) {
    const n = 20 + Math.floor(r() * 30);
    const x0 = 20 + r() * (W - 80), y0 = 60 + r() * (H - 120), len = 8 + r() * 28, ph = r() * 6;
    const pts: InkPoint[] = [];
    for (let k = 0; k < n; k++) {
      const u = k / (n - 1);
      pts.push({ x: x0 + u * len, y: y0 + Math.sin(u * 6 + ph) * 5, t: Math.round(k * 4.17), pressure: 0.3 + 0.5 * Math.sin(u * Math.PI), tilt: 0.7, orientation: 3.9 });
    }
    out.push({ path: pathOf(tessellateTs({ ...brushOf(), points: pts }).outlines as [number, number][][]), color: '#101010' });
  }
  return out;
}
function drawDenseDry() {
  dry.ctx.fillStyle = '#ffffff'; dry.ctx.fillRect(0, 0, W, H);
  dry.ctx.fillStyle = '#101010';
  for (const d of denseDry) dry.ctx.fill(d.path, 'nonzero');
  for (const d of dryCache) dry.ctx.fill(d.path, 'nonzero');
}
function setup(o: Partial<Opts>) {
  Object.assign(opts, o);
  if (opts.idleRaf) ensureRaf();
  for (const k of Object.keys(stats) as (keyof typeof stats)[]) { const v = stats[k]; if (Array.isArray(v)) { if (k === 'frameDtIdx') (v as number[][]).forEach((a) => (a.length = 0)); else (v as unknown[]).length = 0; } else (stats[k] as number) = 0; }
  dryCache.length = 0; cur = null; pendingEventTs = 0; predictedTail = []; lastFrame = 0;
  wet.ctx.clearRect(0, 0, W, H);
  dry.ctx.fillStyle = '#ffffff'; dry.ctx.fillRect(0, 0, W, H);
  const domHost = $('dom'); domHost.innerHTML = '';
  denseDry = [];
  if (opts.dense === 'bitmap' || opts.dense === 'redraw') { denseDry = buildDense(); drawDenseDry(); }
  if (opts.dense === 'dom') {
    const f = document.createDocumentFragment();
    const r = seeded(7);
    for (let i = 0; i < 3000; i++) { const d = document.createElement('div'); d.className = 'cell'; d.style.left = Math.floor(r() * W) + 'px'; d.style.top = Math.floor(r() * H) + 'px'; d.textContent = 'x' + i; f.appendChild(d); }
    domHost.appendChild(f);
  }
  renderPanel();
}

// ---- pointer events ----
function rec(e: PointerEvent): Rec { return { t: e.timeStamp, pressure: e.pressure, tiltX: e.tiltX, tiltY: e.tiltY, twist: e.twist, tangential: e.tangentialPressure, buttons: e.buttons, button: e.button, type: e.type, pointerType: e.pointerType, x: e.clientX, y: e.clientY }; }
const area = $('wet');
(area.style as CSSStyleDeclaration & { touchAction: string }).touchAction = 'none';
let inkPresenter: { updateInkTrailStartPoint(e: PointerEvent, s: { color: string; diameter: number }): void } | null = null;
if (opts.ink && 'ink' in navigator) {
  (navigator as unknown as { ink: { requestPresenter(o: object): Promise<typeof inkPresenter> } }).ink.requestPresenter({ presentationArea: wet.c }).then((p) => { inkPresenter = p; renderPanel(); }).catch(() => undefined);
}
area.addEventListener('pointerdown', (e) => {
  const pe = e as PointerEvent;
  if (!stats.firstEventTs) stats.firstEventTs = pe.timeStamp;
  stats.received.push(rec(pe)); stats.downs++;
  try { area.setPointerCapture(pe.pointerId); } catch { /* synthetic ids */ }
  curT0 = pe.timeStamp;
  cur = { id: 's' + stats.strokes, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: Math.round(pe.timeStamp), points: [toPoint(pe)] };
  pendingEventTs = pe.timeStamp;
  if (opts.draw === 'immediate') drawWet(performance.now());
  ensureRaf();
});
area.addEventListener('pointermove', (e) => {
  const pe = e as PointerEvent;
  const h = performance.now();
  const lag = h - pe.timeStamp;
  const co = pe.getCoalescedEvents ? pe.getCoalescedEvents() : [];
  const pred = opts.predicted && pe.getPredictedEvents ? pe.getPredictedEvents() : [];
  stats.perMove.push({ co: co.length, pr: pred.length, lag });
  const list = co.length ? co : [pe];
  for (const c of list) stats.received.push(rec(c));
  if (!cur) { stats.hovers++; return; }
  stats.evToHandler.push(lag);
  for (const c of list) cur.points.push(toPoint(c));
  predictedTail = pred.map(toPoint);
  inkPresenter?.updateInkTrailStartPoint(pe, { color: '#101010', diameter: 4 });
  pendingEventTs = pe.timeStamp;
  if (opts.draw === 'immediate') drawWet(performance.now()); else ensureRaf();
});
function finish(pe: PointerEvent, cancel: boolean) {
  stats.received.push(rec(pe)); if (cancel) stats.cancels++; else stats.ups++;
  if (cur && !cancel) {
    cur.points.push(toPoint(pe));
    const { outlines } = tessellateTs({ ...brushOf(), points: cur.points });
    dryCache.push({ path: pathOf(outlines as [number, number][][]), color: '#101010' });
    dry.ctx.fillStyle = '#101010'; dry.ctx.fill(dryCache[dryCache.length - 1]!.path, 'nonzero');
    stats.strokes++;
  }
  cur = null; predictedTail = [];
  wet.ctx.clearRect(0, 0, W, H);
  lastFrame = 0;
}
area.addEventListener('pointerup', (e) => finish(e as PointerEvent, false));
area.addEventListener('pointercancel', (e) => finish(e as PointerEvent, true));
area.addEventListener('contextmenu', (e) => e.preventDefault());

// frame timing outside strokes is not interesting; strokeFrameDt covers it
const eventTimingTypes: Record<string, number[]> = {};
try {
  new PerformanceObserver((l) => { for (const en of l.getEntries()) (eventTimingTypes[en.name] ||= []).push(en.duration); }).observe({ type: 'event', durationThreshold: 16, buffered: true } as PerformanceObserverInit);
} catch { /* not supported */ }

// ---- results ----
const pct = (a: number[], p: number) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!.toFixed(2); };
const sum = (a: number[]) => ({ n: a.length, p50: pct(a, 50), p95: pct(a, 95), p99: pct(a, 99), max: a.length ? +Math.max(...a).toFixed(2) : null, mean: a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(2) : null });
function range(a: number[]) { return a.length ? { min: +Math.min(...a).toFixed(3), max: +Math.max(...a).toFixed(3) } : null; }
function collect() {
  const pm = stats.perMove;
  const down = stats.received.filter((r) => r.type === 'pointermove' && r.buttons !== 0 || r.type === 'pointerdown');
  const types = [...new Set(stats.received.map((r) => r.pointerType))];
  return {
    opts: { ...opts },
    env: { ua: navigator.userAgent, dpr, screen: `${screen.width}x${screen.height}`, desynchronizedRequested: desync, desynchronizedReported: wetAttrs.desynchronized, hasInkApi: 'ink' in navigator, inkPresenterActive: !!inkPresenter, maxTouchPoints: navigator.maxTouchPoints },
    counts: { strokes: stats.strokes, downs: stats.downs, ups: stats.ups, cancels: stats.cancels, hoverMoves: stats.hovers, pointermoveEvents: pm.length, eventsInclCoalesced: stats.received.length },
    pointerTypes: types,
    pressure: range(down.map((r) => r.pressure)), tiltX: range(down.map((r) => r.tiltX)), tiltY: range(down.map((r) => r.tiltY)), twist: range(down.map((r) => r.twist)), tangentialPressure: range(down.map((r) => r.tangential)),
    buttonsSeen: [...new Set(stats.received.map((r) => r.buttons))],
    coalesced: { perMove: sum(pm.map((m) => m.co)), movesWithMoreThan1: pm.filter((m) => m.co > 1).length, totalCoalescedChildren: pm.reduce((a, m) => a + m.co, 0) },
    predicted: { perMove: sum(pm.map((m) => m.pr)), movesWithPredicted: pm.filter((m) => m.pr > 0).length },
    latencyMs: { eventToHandler: sum(stats.evToHandler), eventToRafStart: sum(stats.evToRaf), eventToDrawDone: sum(stats.evToDrawDone), drawCall: sum(stats.drawMs), tessellateWet: sum(stats.tessMs) },
    frameMs: { duringStroke: sum(stats.strokeFrameDt), byIndexInStroke: stats.frameDtIdx.map((a) => sum(a)), over20ms: stats.strokeFrameDt.filter((d) => d > 20).length, over33ms: stats.strokeFrameDt.filter((d) => d > 33).length, over50ms: stats.strokeFrameDt.filter((d) => d > 50).length },
    eventTiming16ms: Object.fromEntries(Object.entries(eventTimingTypes).map(([k, v]) => [k, sum(v)])),
  };
}
function renderPanel() {
  const r = collect();
  $('panel').textContent =
    `pointerTypes ${r.pointerTypes.join(',') || '-'}  strokes ${r.counts.strokes}  moves ${r.counts.pointermoveEvents} (+coalesced ${r.counts.eventsInclCoalesced})\n` +
    `pressure ${JSON.stringify(r.pressure)}  tiltX ${JSON.stringify(r.tiltX)}  tiltY ${JSON.stringify(r.tiltY)}  twist ${JSON.stringify(r.twist)}\n` +
    `coalesced/move p50 ${r.coalesced.perMove.p50} max ${r.coalesced.perMove.max}   predicted/move p50 ${r.predicted.perMove.p50} max ${r.predicted.perMove.max}\n` +
    `event->handler p50 ${r.latencyMs.eventToHandler.p50} p95 ${r.latencyMs.eventToHandler.p95}   event->rAF p50 ${r.latencyMs.eventToRafStart.p50} p95 ${r.latencyMs.eventToRafStart.p95}   event->drawDone p50 ${r.latencyMs.eventToDrawDone.p50} p95 ${r.latencyMs.eventToDrawDone.p95} p99 ${r.latencyMs.eventToDrawDone.p99}\n` +
    `draw call p50 ${r.latencyMs.drawCall.p50} p95 ${r.latencyMs.drawCall.p95}   frame dt p50 ${r.frameMs.duringStroke.p50} p95 ${r.frameMs.duringStroke.p95} max ${r.frameMs.duringStroke.max}  >20ms ${r.frameMs.over20ms}\n` +
    `desynchronized requested/reported ${r.env.desynchronizedReported}  dpr ${dpr}  ink api ${r.env.hasInkApi}  presenter ${r.env.inkPresenterActive}  mode ${opts.draw}/${opts.dense}`;
}
setInterval(renderPanel, 500);
const w = window as unknown as Record<string, unknown>;
w.__setup = setup; w.__collect = collect; w.__received = () => stats.received.slice(); w.__ready = true;
(window as unknown as { __opts: Opts }).__opts = opts;
for (const b of ['draw', 'dense']) {
  const sel = document.getElementById('sel-' + b) as HTMLSelectElement | null;
  if (sel) { sel.value = (opts as unknown as Record<string, string>)[b]!; sel.onchange = () => setup({ [b]: sel.value } as Partial<Opts>); }
}
$('btn-reset').onclick = () => setup({});
$('btn-save').onclick = () => {
  const blob = new Blob([JSON.stringify({ result: collect(), samples: stats.received.slice(0, 5000), when: new Date().toISOString() }, null, 1)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'pen-latency-result.json'; a.click();
};
setup({});
void auto;
