import * as Y from 'yjs';
import { CanvasDoc } from '../src/doc.ts';
import { CanvasEngine, MAX_ZOOM, MIN_ZOOM } from '../src/engine.ts';
import { mountTiptap } from '../src/text-edit.ts';

const W = 1600, H = 900;
declare global { interface Window { __SCENE_B64: string; __bench: any; __engine: CanvasEngine; __cd: CanvasDoc } }

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! : 0; };

let loafs: { dur: number; block: number }[] = [];
try {
  new PerformanceObserver((l) => { for (const e of l.getEntries() as any[]) loafs.push({ dur: e.duration, block: e.blockingDuration ?? 0 }); }).observe({ type: 'long-animation-frame', buffered: false });
} catch { /* not supported */ }

function load(): { engine: CanvasEngine; cd: CanvasDoc; loadMs: number; decodeMs: number; engineMs: number } {
  const stage = document.getElementById('stage')!;
  stage.replaceChildren();
  const t0 = performance.now();
  const bytes = b64ToBytes(window.__SCENE_B64);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, bytes);
  const cd = new CanvasDoc(doc);
  const t1 = performance.now();
  const engine = new CanvasEngine({ container: stage, cd, width: W, height: H, mountTextEditor: (host, frag) => mountTiptap(host, frag) });
  const t2 = performance.now();
  window.__engine = engine;
  window.__cd = cd;
  return { engine, cd, loadMs: t2 - t0, decodeMs: t1 - t0, engineMs: t2 - t1 };
}

function wheel(el: HTMLElement, dx: number, dy: number, ctrl = false, cx = W / 2, cy = H / 2) {
  const r = el.getBoundingClientRect();
  el.dispatchEvent(new WheelEvent('wheel', { deltaX: dx, deltaY: dy, ctrlKey: ctrl, clientX: r.left + cx, clientY: r.top + cy, bubbles: true, cancelable: true }));
}
function ptr(el: HTMLElement, type: string, id: number, x: number, y: number) {
  const r = el.getBoundingClientRect();
  el.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: r.left + x, clientY: r.top + y, button: 0, bubbles: true, isPrimary: id === 1 }));
}

interface Scenario { name: string; seconds: number; setup(e: CanvasEngine, cd: CanvasDoc, el: HTMLElement): void; step(t: number, dt: number, e: CanvasEngine, cd: CanvasDoc, el: HTMLElement): void; end?(el: HTMLElement): void }

const frames = (s: number) => Math.round(s * 60);
const SCENARIOS: Scenario[] = [
  {
    name: 'pan-100', seconds: 8,
    setup: (e) => e.setView(-3000, -2000, 1),
    // ~1,200 px/s continuous wheel-pan along a Lissajous path
    step: (t, dt, e, _cd, el) => { void e; wheel(el, -Math.cos(t / 900) * 1200 * dt / 1000, -Math.sin(t / 1300) * 800 * dt / 1000); },
  },
  {
    name: 'pan-25', seconds: 8,
    setup: (e) => e.setView(-500, -300, 0.25),
    step: (t, dt, _e, _cd, el) => { wheel(el, -Math.cos(t / 900) * 1200 * dt / 1000, -Math.sin(t / 1300) * 800 * dt / 1000); },
  },
  {
    name: 'pan-10-all-visible', seconds: 8,
    setup: (e) => e.setView(100, 60, 0.1),
    step: (t, dt, _e, _cd, el) => { wheel(el, -Math.cos(t / 900) * 1200 * dt / 1000, -Math.sin(t / 1300) * 800 * dt / 1000); },
  },
  (() => {
    // two-finger pinch across the full range: 10% -> 800% -> 10% over 16 s, ~0.8 octave/s, around a drifting centre
    let d = 120, cx = W / 2, cy = H / 2, started = false, dir = 1;
    return {
      name: 'pinch-full-range', seconds: 16,
      setup: (e: CanvasEngine) => { e.setView(300, 100, MIN_ZOOM); d = 120; started = false; dir = 1; },
      step: (t: number, dt: number, e: CanvasEngine, _cd: CanvasDoc, el: HTMLElement) => {
        if (!started) { started = true; ptr(el, 'pointerdown', 1, cx - d / 2, cy); ptr(el, 'pointerdown', 2, cx + d / 2, cy); }
        const oct = Math.log2(MAX_ZOOM / MIN_ZOOM); // 6.3
        const per = (oct / 8) * (dt / 1000); // octaves this frame
        if (e.view.zoom >= MAX_ZOOM * 0.99) dir = -1;
        d *= Math.pow(2, dir * per);
        cx = W / 2 + Math.sin(t / 2000) * 300; cy = H / 2 + Math.cos(t / 2500) * 150;
        ptr(el, 'pointermove', 1, cx - d / 2, cy);
        ptr(el, 'pointermove', 2, cx + d / 2, cy);
      },
      end: (el: HTMLElement) => { ptr(el, 'pointerup', 1, 0, 0); ptr(el, 'pointerup', 2, 0, 0); },
    } as Scenario;
  })(),
  (() => {
    // three flings: 4,000 px/s initial velocity, exponential friction (tau 0.5 s), at 50 %
    let v = 0, ang = 0, since = 0;
    return {
      name: 'fling-50', seconds: 9,
      setup: (e: CanvasEngine) => { e.setView(-800, -500, 0.5); v = 0; since = 1e9; ang = 0; },
      step: (_t: number, dt: number, _e: CanvasEngine, _cd: CanvasDoc, el: HTMLElement) => {
        since += dt;
        if (since > 3000) { since = 0; v = 4000; ang += 2.1; }
        v *= Math.exp(-dt / 500);
        const px = v * dt / 1000;
        wheel(el, Math.cos(ang) * px, Math.sin(ang) * px);
      },
    } as Scenario;
  })(),
  (() => {
    let ids: string[] = [];
    return {
      name: 'drag-50-selected', seconds: 6,
      setup: (e: CanvasEngine) => { e.setView(-3400, -2200, 1); e.renderFrame(); const [x0, y0] = e.screenToWorld(0, 0), [x1, y1] = e.screenToWorld(W, H); ids = e.marquee(x0, y0, x1, y1).slice(0, 50); e.select(ids); },
      step: (t: number, dt: number, _e: CanvasEngine, cd: CanvasDoc) => { cd.move(ids, Math.cos(t / 400) * 4, Math.sin(t / 400) * 4); },
    } as Scenario;
  })(),
];

async function runScenario(sc: Scenario, engine: CanvasEngine, cd: CanvasDoc, throttleNote = ''): Promise<any> {
  const el = document.getElementById('stage')!;
  engine.clearTileCache();
  engine.selection.clear();
  sc.setup(engine, cd, el);
  // warm: 40 static frames so the start view is tiled
  for (let i = 0; i < 40; i++) { await new Promise((r) => requestAnimationFrame(r)); engine.renderFrame(); }
  loafs = [];
  const dts: number[] = [];
  const work: number[] = [];
  let tilesRastered = 0, rasterMs = 0, maxDom = 0, missingFrames = 0, elDrawn = 0;
  const heap0 = (performance as any).memory?.usedJSHeapSize ?? 0;
  return await new Promise((resolve) => {
    let last = 0, t0 = 0;
    const tick = (ts: number) => {
      if (!t0) { t0 = ts; last = ts; requestAnimationFrame(tick); return; }
      const dt = ts - last;
      last = ts;
      dts.push(dt);
      const w0 = performance.now();
      sc.step(ts - t0, dt, engine, cd, el);
      engine.renderFrame();
      work.push(performance.now() - w0);
      tilesRastered += engine.stats.tilesRastered;
      rasterMs += engine.stats.rasterMs;
      elDrawn += engine.stats.elementsDrawn;
      if (engine.stats.tilesMissing > 0) missingFrames++;
      maxDom = Math.max(maxDom, engine.stats.domNodes);
      if (ts - t0 < sc.seconds * 1000) requestAnimationFrame(tick);
      else {
        sc.end?.(el);
        const dur = ts - t0;
        const med = pct(dts, 50);
        const mem = (performance as any).memory;
        resolve({
          scenario: sc.name, note: throttleNote, frames: dts.length, durationMs: Math.round(dur),
          fpsAvg: +(dts.length / (dur / 1000)).toFixed(1), fpsMedian: +(1000 / med).toFixed(1),
          frameMsMedian: +med.toFixed(2), frameMsP95: +pct(dts, 95).toFixed(2), frameMsP99: +pct(dts, 99).toFixed(2), frameMsMax: +Math.max(...dts).toFixed(1),
          dropped25ms: dts.filter((d) => d > 25).length, droppedPct: +((dts.filter((d) => d > 25).length / dts.length) * 100).toFixed(1),
          workMsP50: +pct(work, 50).toFixed(2), workMsP95: +pct(work, 95).toFixed(2), workMsMax: +Math.max(...work).toFixed(1),
          loafCount: loafs.length, loafTotalMs: Math.round(loafs.reduce((a, b) => a + b.dur, 0)), loafBlockingMs: Math.round(loafs.reduce((a, b) => a + b.block, 0)),
          tilesRastered, rasterMsTotal: Math.round(rasterMs), framesWithMissingTiles: missingFrames, maxDomNodes: maxDom, avgElementsDrawnPerFrame: Math.round(elDrawn / dts.length),
          jsHeapMB: mem ? +(mem.usedJSHeapSize / 1048576).toFixed(1) : null, jsHeapDeltaMB: mem ? +((mem.usedJSHeapSize - heap0) / 1048576).toFixed(1) : null,
          tileCacheMB: +(engine.tileCacheBytes / 1048576).toFixed(0), tiles: engine.tileCount, visibleAtEnd: engine.visibleCount(), zoomAtEnd: +engine.view.zoom.toFixed(3),
        });
      }
    };
    requestAnimationFrame(tick);
  });
}

function micro(engine: CanvasEngine) {
  // hit testing and spatial queries at 5,000 elements
  engine.setView(-3000, -2000, 1);
  engine.renderFrame();
  const N = 2000;
  const t0 = performance.now();
  let hits = 0;
  for (let i = 0; i < N; i++) if (engine.hitTest(2000 + ((i * 37) % 3000), 1500 + ((i * 53) % 2000)) !== null) hits++;
  const hitMs = (performance.now() - t0) / N;
  const t1 = performance.now();
  for (let i = 0; i < 500; i++) engine.marquee(1000 + i, 1000 + i, 2800 + i, 1900 + i);
  const marqueeMs = (performance.now() - t1) / 500;
  const t2 = performance.now();
  // full tessellation of every ink element (cold path cost, normally spread over frames)
  let n = 0;
  for (const rt of (engine as any).rts.values()) if (rt.kind === 'ink') { (engine as any).ensurePath(rt); n++; }
  const tessMs = performance.now() - t2;
  return { hitTestMsAvg: +hitMs.toFixed(4), hitRate: hits / N, marqueeQueryMsAvg: +marqueeMs.toFixed(4), tessellateAllInkMs: +tessMs.toFixed(0), inkElements: n };
}

window.__bench = {
  scenarios: SCENARIOS.map((s) => s.name),
  async init() {
    const r = load();
    return { dpr: devicePixelRatio, ua: navigator.userAgent, loadMs: +r.loadMs.toFixed(1), decodeApplyMs: +r.decodeMs.toFixed(1), engineBuildMs: +r.engineMs.toFixed(1), elements: r.engine.count, indexSize: r.engine.indexSize };
  },
  micro() { return micro(window.__engine); },
  async run(name: string, note = '') {
    const sc = SCENARIOS.find((s) => s.name === name)!;
    return runScenario(sc, window.__engine, window.__cd, note);
  },
  /** First paint of the zoom-to-fit view (all 5,000 elements, cold cache). */
  async coldFit() {
    const e = window.__engine;
    e.clearTileCache();
    e.fit();
    const t0 = performance.now();
    let n = 0;
    do { await new Promise((r) => requestAnimationFrame(r)); e.renderFrame(); n++; } while (e.pending && n < 600);
    return { frames: n, ms: +(performance.now() - t0).toFixed(0), zoom: +e.view.zoom.toFixed(3) };
  },
};
