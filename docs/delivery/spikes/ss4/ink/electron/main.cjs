// Electron launcher for the pen latency harness.
//   interactive (real pen):  electron.exe main.cjs [--query "draw=immediate&dense=redraw&ink=1"]   (run-pen-latency.cmd; RESULTS_B.md)
//   automated (CDP pen):     electron.exe main.cjs --auto [--out result.json] [--hz 240] [--points 1500]
// Uses the repo's Electron (45.x). Nothing here is part of the app.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const AUTO = args.includes('--auto');
const HZ = Number(flag('--hz', '240'));
const POINTS = Number(flag('--points', '1500'));
const OUT = flag('--out', path.join(__dirname, 'results-electron.json'));
// Chromium switches that matter for pen input: keep native Windows Ink / pointer path on (default), no throttling.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
if (args.includes('--disable-gpu')) app.disableHardwareAcceleration();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Number(process.hrtime.bigint()) / 1e6;

function loadReplay(maxPoints) {
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'dense-page.json'), 'utf8'));
  const strokes = [];
  let n = 0;
  for (const s of fx.strokes) {
    const pts = [];
    for (let i = 0; i < s.pts.length; i += 6) pts.push({ x: s.pts[i], y: s.pts[i + 1], t: s.pts[i + 2], pressure: s.pts[i + 3], tilt: s.pts[i + 4], orientation: s.pts[i + 5] });
    if (pts.length < 3) continue;
    strokes.push(pts);
    n += pts.length;
    if (n >= maxPoints) break;
  }
  return strokes;
}

async function main() {
  await app.whenReady();
  const win = new BrowserWindow({ width: 860, height: 960, useContentSize: true, show: true, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const extra = flag('--query', '');
  await win.loadFile(path.join(__dirname, 'pen-latency.html'), { search: (AUTO ? 'auto=1&' : '') + extra });
  if (!AUTO) return; // interactive: the owner draws with a real pen; the page shows the numbers and has a Save result JSON button

  const wc = win.webContents;
  wc.debugger.attach('1.3');
  const send = (m, p) => wc.debugger.sendCommand(m, p);
  const ev = (code) => wc.executeJavaScript(code);
  await ev('new Promise(r => { const t = setInterval(() => { if (window.__ready) { clearInterval(t); r(); } }, 20); })');
  win.focus();

  const rect = await ev('(() => { const r = document.getElementById("wet").getBoundingClientRect(); return { x: r.left, y: r.top }; })()');
  const replay = loadReplay(POINTS);
  const periodMs = 1000 / HZ;
  const result = { when: new Date().toISOString(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, platform: process.platform + ' ' + process.getSystemVersion(), gpu: app.getGPUFeatureStatus(), hz: HZ, replayStrokes: replay.length, replayPoints: replay.reduce((a, s) => a + s.length, 0), scenarios: [] };

  // CDP pen event from a fixture point (tilt+orientation -> tiltX/tiltY degrees, twist degrees 0..359)
  const toCdp = (p) => {
    const tanT = Math.tan(p.tilt), tx = Math.atan(tanT * Math.cos(p.orientation)) * 180 / Math.PI, ty = Math.atan(tanT * Math.sin(p.orientation)) * 180 / Math.PI;
    return { x: rect.x + 10 + p.x, y: rect.y + 10 + p.y, force: p.pressure, tiltX: Math.round(tx), tiltY: Math.round(ty), twist: Math.round((p.orientation * 180 / Math.PI)) % 360 };
  };

  async function runReplay(label, tweak) {
    if (tweak.query !== undefined) { await win.loadFile(path.join(__dirname, 'pen-latency.html'), { search: 'auto=1&' + tweak.query }); await ev('new Promise(r => { const t = setInterval(() => { if (window.__ready) { clearInterval(t); r(); } }, 20); })'); const r2 = await ev('(() => { const r = document.getElementById("wet").getBoundingClientRect(); return { x: r.left, y: r.top }; })()'); rect.x = r2.x; rect.y = r2.y; }
    await ev(`window.__setup(${JSON.stringify({ busy: 0, idleRaf: false, ...Object.fromEntries(Object.entries(tweak).filter(([k]) => k !== 'query')) })})`);
    await sleep(300);
    const sent = [];
    // hover over the surface first: pen hover (pressure 0, no buttons)
    const first = toCdp(replay[0][0]);
    for (let i = 0; i < 6; i++) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: first.x - 6 + i, y: first.y, pointerType: 'pen', button: 'none', buttons: 0, force: 0, tiltX: first.tiltX, tiltY: first.tiltY, twist: first.twist });
      await sleep(4);
    }
    const t0 = now();
    let sched = t0, late = []; const inflight = [];
    for (const stroke of replay) {
      const s0 = toCdp(stroke[0]);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: s0.x, y: s0.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'pen', force: s0.force, tiltX: s0.tiltX, tiltY: s0.tiltY, twist: s0.twist });
      sent.push({ type: 'down', ...s0 });
      for (let i = 1; i < stroke.length; i++) {
        sched += periodMs; // fixed 240 Hz grid (the fixtures' own timestamps jitter around it)
        let w = sched - now();
        if (w > 2) await sleep(w - 1.5);
        while (now() < sched) { /* spin to the grid */ }
        late.push(now() - sched);
        const c = toCdp(stroke[i]);
        inflight.push(send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y, button: 'left', buttons: 1, pointerType: 'pen', force: c.force, tiltX: c.tiltX, tiltY: c.tiltY, twist: c.twist })); // pipelined: not awaited, so the 240 Hz grid is kept
        sent.push({ type: 'move', ...c });
      }
      await Promise.all(inflight); inflight.length = 0;
      const last = toCdp(stroke[stroke.length - 1]);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: last.x, y: last.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'pen', force: 0, tiltX: last.tiltX, tiltY: last.tiltY, twist: last.twist });
      sched += 40; // pen-up gap between strokes
      await sleep(Math.max(0, sched - now() - 1));
    }
    const wallMs = now() - t0;
    await sleep(400);
    const page = await ev('window.__collect()');
    const recv = await ev('window.__received()');
    // compare what arrived (down + moves, in order) with what was sent
    const down = recv.filter((r) => (r.type === 'pointerdown') || (r.type === 'pointermove' && r.buttons !== 0));
    const sentDown = sent;
    const n = Math.min(down.length, sentDown.length);
    let maxP = 0, maxTx = 0, maxTy = 0, twistExact = 0, posMax = 0, pTypeOk = 0;
    for (let i = 0; i < n; i++) {
      const a = down[i], b = sentDown[i];
      maxP = Math.max(maxP, Math.abs(a.pressure - b.force));
      maxTx = Math.max(maxTx, Math.abs(a.tiltX - b.tiltX)); maxTy = Math.max(maxTy, Math.abs(a.tiltY - b.tiltY));
      if (a.twist === b.twist) twistExact++;
      posMax = Math.max(posMax, Math.hypot(a.x - b.x, a.y - b.y));
      if (a.pointerType === 'pen') pTypeOk++;
    }
    const lateS = late.sort((x, y) => x - y);
    result.scenarios.push({ label, sentEvents: sent.length, receivedDownEvents: down.length, compared: n, maxPressureErr: +maxP.toFixed(4), maxTiltXErr: maxTx, maxTiltYErr: maxTy, twistExactFraction: +(twistExact / Math.max(1, n)).toFixed(4), maxPosErrPx: +posMax.toFixed(2), pointerTypePenFraction: +(pTypeOk / Math.max(1, n)).toFixed(4), driver: { wallSec: +(wallMs / 1000).toFixed(2), achievedHz: +(sent.filter((s) => s.type === 'move').length / (wallMs / 1000)).toFixed(1), lateP50Ms: +lateS[Math.floor(lateS.length * 0.5)].toFixed(3), lateP95Ms: +lateS[Math.floor(lateS.length * 0.95)].toFixed(3) }, page });
    console.log(label, 'sent', sent.length, 'recv', down.length, 'p50 ev->drawDone', page.latencyMs.eventToDrawDone.p50, 'frame p95', page.frameMs.duringStroke.p95);
  }

  const matrix = [
    ['raf / empty page', { draw: 'raf', dense: 'none' }],
    ['immediate / empty page', { draw: 'immediate', dense: 'none' }],
    ['raf / dense page bitmap cache', { draw: 'raf', dense: 'bitmap' }],
    ['raf / dense page redrawn every frame', { draw: 'raf', dense: 'redraw' }],
    ['raf / 3000-node DOM page', { draw: 'raf', dense: 'dom' }],
    ['raf / 12 ms busy main thread per frame', { draw: 'raf', dense: 'none', busy: 12 }],
    ['immediate / 12 ms busy main thread per frame', { draw: 'immediate', dense: 'none', busy: 12 }],
    ['control: raf / empty / NOT desynchronized', { draw: 'raf', dense: 'none', query: 'desync=0' }],
    ['control: raf / empty / continuous rAF loop', { draw: 'raf', dense: 'none', query: 'idleRaf=1', idleRaf: true }],
    ['immediate / empty / continuous rAF loop', { draw: 'immediate', dense: 'none', query: 'idleRaf=1', idleRaf: true }],
  ];
  for (const [label, t] of matrix) await runReplay(label, t);

  // eraser / barrel button probe: buttons bit 32 (pen eraser) and 2 (barrel) through CDP
  await ev('window.__setup({})');
  const probe = [];
  for (const [name, buttons, button] of [['barrel (buttons=2)', 3, 'left'], ['eraser (buttons=32)', 33, 'left']]) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x + 100, y: rect.y + 100, button, buttons, clickCount: 1, pointerType: 'pen', force: 0.5, tiltX: 10, tiltY: 5, twist: 45 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x + 110, y: rect.y + 100, button, buttons, pointerType: 'pen', force: 0.5, tiltX: 10, tiltY: 5, twist: 45 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x + 110, y: rect.y + 100, button, buttons: 0, clickCount: 1, pointerType: 'pen', force: 0, tiltX: 10, tiltY: 5, twist: 45 });
    await sleep(100);
    const r = await ev('window.__received().map(r => ({ type: r.type, buttons: r.buttons, button: r.button, pressure: r.pressure }))');
    probe.push({ name, events: r.slice(0, 6) });
    await ev('window.__setup({})');
  }
  result.buttonProbe = probe;

  // touch route (Input.dispatchTouchEvent) with force/tilt/twist, to see whether it reports pointerType touch with the same fields
  await ev('window.__setup({})');
  const tp = { x: rect.x + 200, y: rect.y + 200, force: 0.6, tiltX: 20, tiltY: -10, twist: 90, id: 1, radiusX: 2, radiusY: 2 };
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tp] });
  await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...tp, x: tp.x + 10 }] });
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(100);
  result.touchProbe = await ev('window.__received().map(r => ({ type: r.type, pointerType: r.pointerType, pressure: r.pressure, tiltX: r.tiltX, tiltY: r.tiltY, twist: r.twist }))');

  fs.writeFileSync(OUT, JSON.stringify(result, null, 1));
  console.log('wrote', OUT);
  app.quit();
}
main().catch((e) => { console.error(e); app.exit(1); });
