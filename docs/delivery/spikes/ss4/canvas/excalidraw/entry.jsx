import React from 'react';
import { createRoot } from 'react-dom/client';
import { Excalidraw, restoreElements } from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';

const W = 1600, H = 900;
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
let api = null;

function bitmapDataURL(i) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 192; const g = c.getContext('2d');
  const hue = (i * 47) % 360; const gr = g.createLinearGradient(0, 0, 256, 192); gr.addColorStop(0, `hsl(${hue} 60% 55%)`); gr.addColorStop(1, `hsl(${(hue + 80) % 360} 65% 35%)`);
  g.fillStyle = gr; g.fillRect(0, 0, 256, 192);
  let s = i + 1; const r = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let k = 0; k < 40; k++) { g.fillStyle = `hsla(${(hue + r() * 200) % 360} 70% 50% / .55)`; g.beginPath(); g.arc(r() * 256, r() * 192, 6 + r() * 30, 0, 6.3); g.fill(); }
  return c.toDataURL('image/png');
}

function build(scene) {
  const els = []; const files = {};
  const byId = new Map(); for (const s of scene) if (s.id) byId.set(s.id, s);
  let n = 0;
  const base = (type, x, y, w, h, extra = {}) => ({ id: 'e' + n++, type, x, y, width: w, height: h, angle: 0, strokeColor: '#e8e8ea', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 0, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: n * 7919, version: 1, versionNonce: n * 104729, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, ...extra });
  const shaIds = new Set();
  for (const s of scene) {
    if (s.kind === 'ink') {
      const p = s.pts; if (p.length < 2) continue;
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const q of p) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
      els.push(base('freedraw', p[0][0], p[0][1], x1 - x0, y1 - y0, { strokeColor: s.color === 'auto' ? '#e8e8ea' : s.color, strokeWidth: 2, points: p.map((q) => [q[0] - p[0][0], q[1] - p[0][1]]), pressures: p.map((q) => q[2]), simulatePressure: false, lastCommittedPoint: null }));
    } else if (s.kind === 'shape') {
      const t = s.d.shape;
      const type = t === 'ellipse' ? 'ellipse' : t === 'diamond' || t === 'triangle' ? 'diamond' : t === 'line' ? 'line' : 'rectangle';
      const fill = s.s.fill ? { backgroundColor: s.s.fill.slice(0, 7) } : {};
      if (type === 'line') els.push(base('line', s.x, s.y, s.w, s.h, { strokeColor: s.s.stroke, points: [[0, 0], [s.w, s.h]], lastCommittedPoint: null, startBinding: null, endBinding: null, startArrowhead: null, endArrowhead: null, polygon: false }));
      else els.push(base(type, s.x, s.y, s.w, s.h, { strokeColor: s.s.stroke, ...fill }));
    } else if (s.kind === 'frame') els.push(base('rectangle', s.x, s.y, s.w, s.h, { strokeStyle: 'dashed', strokeColor: '#8a8f98' }));
    else if (s.kind === 'connector') {
      const a = byId.get(s.ba), b = byId.get(s.bb); if (!a || !b) continue;
      const ax = a.x + a.w / 2, ay = a.y + a.h / 2, bx = b.x + b.w / 2, by = b.y + b.h / 2;
      els.push(base('arrow', ax, ay, Math.abs(bx - ax), Math.abs(by - ay), { points: [[0, 0], [bx - ax, by - ay]], lastCommittedPoint: null, startBinding: null, endBinding: null, startArrowhead: null, endArrowhead: 'arrow', elbowed: false }));
    } else if (s.kind === 'text') {
      els.push(base('text', s.x, s.y, s.w, s.h, { text: s.text, originalText: s.text, fontSize: 14, fontFamily: 2, textAlign: 'left', verticalAlign: 'top', containerId: null, lineHeight: 1.25, autoResize: false }));
    } else if (s.kind === 'card') {
      const rid = 'e' + n; const rect = base('rectangle', s.x, s.y, s.w, s.h, { strokeColor: '#4aa3ff', roundness: { type: 3 }, boundElements: [{ type: 'text', id: 'e' + (n + 1) }] });
      els.push(rect);
      els.push(base('text', s.x + 8, s.y + 8, s.w - 16, s.h - 16, { text: s.d.title + '\n' + (s.d.tags || []).map((t) => '#' + t).join(' ') + '\n' + (s.d.snippet || ''), originalText: s.d.title, fontSize: 12, fontFamily: 2, textAlign: 'left', verticalAlign: 'top', containerId: rect.id, lineHeight: 1.25, autoResize: false }));
    } else if (s.kind === 'image') {
      const i = Number(String(s.d.sha).split('-')[1]); shaIds.add(i);
      els.push(base('image', s.x, s.y, s.w, s.h, { fileId: 'f' + i, status: 'saved', scale: [1, 1], crop: null }));
    }
  }
  for (const i of shaIds) files['f' + i] = { id: 'f' + i, mimeType: 'image/png', dataURL: bitmapDataURL(i), created: 1 };
  return { els, files };
}

function wheelPan() { /* host-driven viewport via updateScene, same as the engine's setView */ }
const view = { tx: 0, ty: 0, zoom: 1 };
const apply = () => api.updateScene({ appState: { scrollX: view.tx / view.zoom, scrollY: view.ty / view.zoom, zoom: { value: view.zoom } } });
const zoomAt = (cx, cy, f) => { const nz = Math.min(8, Math.max(0.1, view.zoom * f)); const k = nz / view.zoom; view.tx = cx - (cx - view.tx) * k; view.ty = cy - (cy - view.ty) * k; view.zoom = nz; };

const SC = [
  { name: 'pan-100', s: 8, setup: () => Object.assign(view, { tx: -3000, ty: -2000, zoom: 1 }), step: (t, dt) => { view.tx -= -Math.cos(t / 900) * 1200 * dt / 1000 * -1; view.ty -= -Math.sin(t / 1300) * 800 * dt / 1000 * -1; } },
  { name: 'pan-25', s: 8, setup: () => Object.assign(view, { tx: -500, ty: -300, zoom: 0.25 }), step: (t, dt) => { view.tx += -Math.cos(t / 900) * 1200 * dt / 1000; view.ty += -Math.sin(t / 1300) * 800 * dt / 1000; } },
  { name: 'pan-10-all-visible', s: 8, setup: () => Object.assign(view, { tx: 100, ty: 60, zoom: 0.1 }), step: (t, dt) => { view.tx += -Math.cos(t / 900) * 1200 * dt / 1000; view.ty += -Math.sin(t / 1300) * 800 * dt / 1000; } },
  (() => { let dir = 1; return { name: 'pinch-full-range', s: 16, setup: () => { Object.assign(view, { tx: 300, ty: 100, zoom: 0.1 }); dir = 1; }, step: (t, dt) => { if (view.zoom >= 7.9) dir = -1; const f = Math.pow(2, dir * (Math.log2(80) / 8) * dt / 1000); zoomAt(W / 2 + Math.sin(t / 2000) * 300, H / 2 + Math.cos(t / 2500) * 150, f); } }; })(),
];
SC[0].step = (t, dt) => { view.tx += -Math.cos(t / 900) * 1200 * dt / 1000; view.ty += -Math.sin(t / 1300) * 800 * dt / 1000; };

async function run(sc) {
  sc.setup(); apply();
  for (let i = 0; i < 40; i++) await new Promise((r) => requestAnimationFrame(r));
  const dts = [], work = [];
  return new Promise((resolve) => {
    let last = 0, t0 = 0;
    const tick = (ts) => {
      if (!t0) { t0 = ts; last = ts; requestAnimationFrame(tick); return; }
      const dt = ts - last; last = ts; dts.push(dt);
      const w0 = performance.now(); sc.step(ts - t0, dt); apply(); work.push(performance.now() - w0);
      if (ts - t0 < sc.s * 1000) requestAnimationFrame(tick);
      else { const dur = ts - t0; const med = pct(dts, 50); resolve({ scenario: sc.name, frames: dts.length, fpsAvg: +(dts.length / (dur / 1000)).toFixed(1), frameMsMedian: +med.toFixed(2), frameMsP95: +pct(dts, 95).toFixed(2), frameMsP99: +pct(dts, 99).toFixed(2), frameMsMax: +Math.max(...dts).toFixed(1), dropped25ms: dts.filter((d) => d > 25).length, droppedPct: +((dts.filter((d) => d > 25).length / dts.length) * 100).toFixed(1), workMsP50: +pct(work, 50).toFixed(2), workMsP95: +pct(work, 95).toFixed(2), jsHeapMB: +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) }); }
    };
    requestAnimationFrame(tick);
  });
}

window.__ex = {
  scenarios: SC.map((s) => s.name),
  async init(scene) {
    const t0 = performance.now();
    const { els, files } = build(scene);
    const restored = restoreElements(els, null, { refreshDimensions: false });
    const host = document.getElementById('root'); host.style.cssText = `width:${W}px;height:${H}px;position:relative`;
    await new Promise((res) => { createRoot(host).render(<Excalidraw excalidrawAPI={(a) => { api = a; }} initialData={{ elements: restored, files, appState: { viewBackgroundColor: '#16181d', theme: 'dark' } }} />); const w = () => (api ? res() : setTimeout(w, 20)); w(); });
    await new Promise((r) => setTimeout(r, 500));
    return { elements: restored.length, buildAndMountMs: Math.round(performance.now() - t0) };
  },
  run: (name) => run(SC.find((s) => s.name === name)),
};
