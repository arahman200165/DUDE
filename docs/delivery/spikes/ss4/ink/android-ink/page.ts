/**
 * Test page for the Android wet-layer handoff (32-SS4 Milestone 963 part B, proof 2). It stands in for the SaveSphere editor bundle:
 * one inline script under the same CSP shape (default-src 'none', script-src 'sha256-...', no 'wasm-unsafe-eval', connect-src 'none'),
 * an "ink container" the page reports to Kotlin, and a dry renderer that is the part-A TypeScript port.
 *
 * Bridge (addJavascriptInterface, as the RN WebView posts through `ReactNativeWebView`):
 *   page -> native   InkBridge.rect(l, t, w, h, dpr)     the container rect in CSS px, on every layout/scroll/resize
 *                    InkBridge.ack(id, recvEpochMs, paintedEpochMs)   the dry stroke is painted (after two animation frames)
 *   native -> page   window.__commit(json)               {id, brush, size, color, pts:[x,y,t,p,tilt,orient,...]} in container CSS px
 */
import { tessellateTs } from '../src/brush-ts.ts';

interface Bridge { rect(l: number, t: number, w: number, h: number, dpr: number): void; ack(id: string, recv: number, painted: number): void; log(s: string): void }
declare const InkBridge: Bridge;

const q = new URLSearchParams(location.search);
const ink = document.getElementById('ink') as HTMLDivElement;
const dry = document.getElementById('dry') as HTMLCanvasElement;
const dpr = window.devicePixelRatio || 1;
const CW = 340, CH = 560;
dry.width = Math.round(CW * dpr); dry.height = Math.round(CH * dpr);
dry.style.width = CW + 'px'; dry.style.height = CH + 'px';
const ctx = dry.getContext('2d')!;
ctx.scale(dpr, dpr);
const epoch = () => performance.timeOrigin + performance.now();

function report() {
  const r = ink.getBoundingClientRect();
  InkBridge.rect(r.left, r.top, r.width, r.height, dpr);
}
let queued = false;
const reportSoon = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; report(); }); };
addEventListener('scroll', reportSoon, { passive: true });
addEventListener('resize', reportSoon);
new ResizeObserver(reportSoon).observe(ink);
addEventListener('load', () => { report(); InkBridge.log('page ready dpr=' + dpr + ' ' + innerWidth + 'x' + innerHeight); });

interface Commit { id: string; brush: 'pressure-pen' | 'marker' | 'highlighter'; size: number; color: string; pts: number[] }
const strokes: Commit[] = [];
function drawOne(c: Commit) {
  const points = [];
  for (let i = 0; i < c.pts.length; i += 6) points.push({ x: c.pts[i]!, y: c.pts[i + 1]!, t: c.pts[i + 2]!, pressure: c.pts[i + 3]!, tilt: c.pts[i + 4]!, orientation: c.pts[i + 5]! });
  const { outlines } = tessellateTs({ brush: c.brush, size: c.size, points });
  const p = new Path2D();
  for (const poly of outlines) { if (poly.length < 3) continue; p.moveTo(poly[0]![0], poly[0]![1]); for (let i = 1; i < poly.length; i++) p.lineTo(poly[i]![0], poly[i]![1]); p.closePath(); }
  ctx.fillStyle = c.color;
  ctx.fill(p, 'nonzero');
}
(window as unknown as Record<string, unknown>).__commit = (json: string) => {
  const recv = epoch();
  const c = JSON.parse(json) as Commit;
  strokes.push(c);
  drawOne(c);
  // two animation frames: the first callback runs before the frame that contains the new pixels, the second after that frame was submitted
  requestAnimationFrame(() => requestAnimationFrame(() => InkBridge.ack(c.id, recv, epoch())));
};
(window as unknown as Record<string, unknown>).__clear = () => { strokes.length = 0; ctx.clearRect(0, 0, CW, CH); };
(window as unknown as Record<string, unknown>).__scrollTo = (y: number) => { window.scrollTo(0, y); };
(window as unknown as Record<string, unknown>).__count = () => strokes.length;
void q;
