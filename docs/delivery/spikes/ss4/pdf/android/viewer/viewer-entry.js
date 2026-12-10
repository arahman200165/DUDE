// Spike viewer for the locked Android WebView (Milestone 965). One inline script; the pdf.js worker is a string turned into a blob: module worker.
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
/* global __PDF_WORKER__, __WORKER_MODULE__ */
const T0 = performance.now();
const post = (o) => window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(o));
const log = (...a) => post({ t: 'log', msg: a.join(' ') });
window.addEventListener('error', (e) => post({ t: 'error', msg: String(e.message) + ' @' + e.lineno }));
window.addEventListener('unhandledrejection', (e) => post({ t: 'error', msg: 'unhandled: ' + (e.reason && e.reason.message || e.reason) }));

// ---- worker from an inlined string
const workerUrl = URL.createObjectURL(new Blob([__PDF_WORKER__], { type: 'text/javascript' }));
const worker = __WORKER_MODULE__ ? new Worker(workerUrl, { type: 'module' }) : new Worker(workerUrl);
worker.addEventListener('error', (e) => post({ t: 'error', msg: 'worker error ' + (e.message || '') + ' ' + (e.filename || '') + ':' + e.lineno + ':' + e.colno }));
worker.addEventListener('messageerror', () => post({ t: 'error', msg: 'worker messageerror' }));
pdfjsLib.GlobalWorkerOptions.workerPort = worker;
document.addEventListener('securitypolicyviolation', (e) => post({ t: 'csp', blocked: e.blockedURI, directive: e.violatedDirective, sample: (e.sample || '').slice(0, 80) }));

const scroller = document.getElementById('scroller'), pagesEl = document.getElementById('pages');
const state = { doc: null, n: 0, pageH: 0, pageW: 0, scale: 1, rotation: 0, views: new Map(), startMs: 0, mode: '', firstPageAt: 0, openAt: 0, renderedMax: 0 };
const b64ToBytes = (b64) => { const s = atob(b64); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };

// ---- byte delivery
let rangeTransport = null, pushBuf = null, pushGot = 0, pendingRanges = 0, rangeCount = 0, rangeBytes = 0;
function openDocument(msg) {
  state.mode = msg.mode; state.startMs = msg.startMs; state.openAt = performance.now();
  const common = { isEvalSupported: false, useSystemFonts: false, disableFontFace: false, enableXfa: false, verbosity: 0, wasmUrl: undefined, useWorkerFetch: false, disableAutoFetch: true };
  let src;
  if (msg.mode === 'intercept') {
    fetch(msg.url, { headers: { Range: 'bytes=0-9' } }).then(async (r) => { const b = new Uint8Array(await r.arrayBuffer()); post({ t: 'fetchProbe', status: r.status, headers: [...r.headers.entries()], bytes: b.length, head: new TextDecoder().decode(b.slice(0, 8)) }); }).catch((e) => post({ t: 'fetchProbe', error: String(e) }));
  }
  if (msg.mode === 'intercept') {
    // The interceptor path reports Content-Length from InputStream.available() and a ranged fetch from a null origin is preflighted (never intercepted): so pdf.js is given the length by the host and every range is a plain GET with ?b=&e=.
    // The length comes from the host; each range is a fetch() of the one intercepted URL.
    rangeTransport = new pdfjsLib.PDFDataRangeTransport(msg.size, null);
    rangeTransport.requestDataRange = (begin, end) => { rangeCount++; rangeBytes += end - begin;
      fetch(msg.url + '?b=' + begin + '&e=' + (end - 1)).then((r) => { if (r.status !== 206 && r.status !== 200) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
        .then((buf) => rangeTransport.onDataRange(begin, new Uint8Array(buf))).catch((e) => post({ t: 'error', msg: 'range fetch ' + begin + ': ' + e.message })); };
    src = { ...common, range: rangeTransport, length: msg.size, rangeChunkSize: msg.rangeChunkSize || 262144 };
  }
  else if (msg.mode === 'range') {
    rangeTransport = new pdfjsLib.PDFDataRangeTransport(msg.size, null);
    rangeTransport.requestDataRange = (begin, end) => { rangeCount++; rangeBytes += end - begin; post({ t: 'range', begin, end }); };
    src = { ...common, range: rangeTransport, length: msg.size, rangeChunkSize: msg.rangeChunkSize || 262144 };
  } else if (msg.mode === 'push') { pushBuf = new Uint8Array(msg.size); pushGot = 0; return; }
  load(src);
}
async function load(src) {
  const task = pdfjsLib.getDocument(src);
  task.onProgress = () => {};
  try { state.doc = await task.promise; } catch (e) { post({ t: 'error', msg: 'getDocument: ' + e.name + ' ' + e.message }); return; }
  const docAt = performance.now();
  state.n = state.doc.numPages;
  const p1 = await state.doc.getPage(1); const vp = p1.getViewport({ scale: 1 });
  state.pageW = vp.width; state.pageH = vp.height;
  buildPlaceholders();
  post({ t: 'doc', pages: state.n, docOpenMs: Math.round(docAt - state.openAt), numPagesToPlaceholdersMs: Math.round(performance.now() - docAt) });
}
function buildPlaceholders() {
  pagesEl.replaceChildren();
  const frag = document.createDocumentFragment();
  for (let i = 0; i < state.n; i++) { const d = document.createElement('div'); d.className = 'page'; d.dataset.i = String(i); frag.appendChild(d); }
  pagesEl.appendChild(frag); sizePlaceholders(); observe();
}
function sizePlaceholders() {
  const vp = state.doc ? { w: state.pageW, h: state.pageH } : { w: 612, h: 792 };
  const swap = state.rotation % 180 === 90; const w = (swap ? vp.h : vp.w) * state.scale, h = (swap ? vp.w : vp.h) * state.scale;
  state.cssW = w; state.cssH = h;
  for (const d of pagesEl.children) { d.style.width = w + 'px'; d.style.height = h + 'px'; }
}
// Virtualization: from scrollTop (uniform page height in this spike; a real viewer keeps prefix sums of per-page heights). IntersectionObserver was dropped: its
// callbacks lag a frame behind programmatic scrolls on a slow (emulated) GPU, which stalled the scroll-through test.
const GAP = 8, MARGIN_PAGES = 1;
function updateVisible() {
  if (!state.doc) return;
  const step = state.cssH + GAP; const top = scroller.scrollTop, bottom = top + scroller.clientHeight;
  const first = Math.max(0, Math.floor((top - 8) / step) - MARGIN_PAGES), last = Math.min(state.n - 1, Math.floor((bottom - 8) / step) + MARGIN_PAGES);
  for (const i of [...state.views.keys()]) if (i < first || i > last) unrenderPage(i);
  for (let i = first; i <= last; i++) renderPage(i);
}
function observe() { scroller.removeEventListener('scroll', updateVisible); scroller.addEventListener('scroll', updateVisible, { passive: true }); updateVisible(); }

// ---- page rendering with a text layer; offscreen pages are released (virtualization)
const waiters = new Map();
async function renderPage(i, opts = {}) {
  const el = pagesEl.children[i]; if (!el) return;
  let v = state.views.get(i);
  if (v && v.key === `${state.scale}|${state.rotation}` && v.done && !opts.force) return;
  if (v) await unrenderPage(i, true);
  const key = `${state.scale}|${state.rotation}`; v = { key, done: false, cancelled: false, t: performance.now() };
  state.views.set(i, v);
  state.renderedMax = Math.max(state.renderedMax, state.views.size);
  try {
    const page = await state.doc.getPage(i + 1);
    if (v.cancelled) return;
    const dpr = window.devicePixelRatio || 1;
    const viewport = page.getViewport({ scale: state.scale, rotation: (page.rotate + state.rotation) % 360 });
    el.style.width = viewport.width + 'px'; el.style.height = viewport.height + 'px';
    const canvas = document.createElement('canvas'); canvas.width = Math.floor(viewport.width * dpr); canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = viewport.width + 'px'; canvas.style.height = viewport.height + 'px';
    const text = document.createElement('div'); text.className = 'textLayer';
    el.style.setProperty('--total-scale-factor', String(viewport.scale)); el.style.setProperty('--scale-factor', String(viewport.scale)); // the text layer's CSS reads these from its page
    pdfjsLib.setLayerDimensions(text, viewport);
    { const W = viewport.rawDims.pageWidth * viewport.scale, H = viewport.rawDims.pageHeight * viewport.scale; const r = viewport.rotation % 360; text.style.transform = r === 90 ? `matrix(0,1,-1,0,${H},0)` : r === 180 ? `matrix(-1,0,0,-1,${W},${H})` : r === 270 ? `matrix(0,-1,1,0,0,${W})` : ''; }
    el.replaceChildren(canvas, text);
    const task = page.render({ canvasContext: canvas.getContext('2d'), viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
    v.task = task;
    const tl = new pdfjsLib.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport });
    v.textLayer = tl; v.page = page; v.viewport = viewport;
    await Promise.all([task.promise, tl.render()]);
    v.done = true; v.ms = performance.now() - v.t;
    if (!state.firstPageAt) { state.firstPageAt = Date.now(); post({ t: 'firstPage', at: state.firstPageAt, sinceStartMs: state.firstPageAt - state.startMs, sincePageLoadMs: Math.round(performance.now() - T0), sinceOpenMs: Math.round(performance.now() - state.openAt), bytesRanges: rangeCount, rangeBytes }); }
    const w = waiters.get(i); if (w) { waiters.delete(i); w(v); }
  } catch (e) { if (e && e.name === 'RenderingCancelledException') return; if (!/cancelled/i.test(String(e && e.message))) post({ t: 'error', msg: `page ${i + 1}: ${e && e.message}` }); const w = waiters.get(i); if (w) { waiters.delete(i); w(null); } }
}
async function unrenderPage(i, silent) {
  const v = state.views.get(i); if (!v) return; v.cancelled = true;
  try { v.task && v.task.cancel(); } catch {}
  try { v.textLayer && v.textLayer.cancel(); } catch {}
  const el = pagesEl.children[i]; if (el) { const c = el.querySelector('canvas'); if (c) { c.width = 0; c.height = 0; } el.replaceChildren(); }
  try { v.page && v.page.cleanup(); } catch {}
  state.views.delete(i);
}
const whenRendered = (i) => new Promise((res) => { const v = state.views.get(i); if (v && v.done) res(v); else waiters.set(i, res); });
const nextFrame = () => new Promise((r) => { let d = false; const f = () => { if (!d) { d = true; r(); } }; requestAnimationFrame(f); setTimeout(f, 50); });

// ---- test drivers (commanded by the host)
async function scrollAll(stepMs) {
  post({ t: 'scrollStart', n: state.n, cssH: state.cssH, clientH: scroller.clientHeight, scrollH: scroller.scrollHeight });
  const times = [], bad = []; const t0 = performance.now(); let alive = 0;
  for (let i = 0; i < state.n; i++) {
    scroller.scrollTop = 8 + i * (state.cssH + GAP); updateVisible(); const s = performance.now();
    await nextFrame();
    const v = await Promise.race([whenRendered(i), new Promise((r) => setTimeout(() => r(null), 15000))]);
    if (!v) { bad.push(i + 1); const sv = state.views.get(i); post({ t: 'stuck', hidden: document.hidden, vis: document.visibilityState, keys: [...state.views.keys()].join(','), page: i + 1, view: sv ? { done: sv.done, cancelled: sv.cancelled, hasTask: !!sv.task, ms: Math.round(performance.now() - sv.t) } : null, alive: state.views.size, scrollTop: scroller.scrollTop }); continue; }
    times.push(performance.now() - s);
    const txt = pagesEl.children[i].querySelector('.textLayer')?.textContent || '';
    const want = `Marker ${String(i + 1).padStart(4, '0')} zebra`;
    if (!txt.includes(want) || !txt.includes(`Page ${i + 1} of ${state.n}`)) bad.push(i + 1);
    alive = Math.max(alive, state.views.size);
    if (i % 50 === 0) post({ t: 'progress', i, ms: Math.round(performance.now() - t0), alive: state.views.size });
    if (stepMs) await new Promise((r) => setTimeout(r, stepMs));
  }
  times.sort((a, b) => a - b); const q = (p) => Math.round(times[Math.floor(p * (times.length - 1))]);
  const mem = performance.memory ? { usedJSHeapMB: +(performance.memory.usedJSHeapSize / 1048576).toFixed(1), totalJSHeapMB: +(performance.memory.totalJSHeapSize / 1048576).toFixed(1) } : {};
  post({ t: 'scrollDone', pages: state.n, totalMs: Math.round(performance.now() - t0), perPageMs: { p50: q(0.5), p95: q(0.95), max: q(1) }, textLayerBadPages: bad.length, badSample: bad.slice(0, 10), maxPagesAliveInDom: alive, ...mem, rangeRequests: rangeCount, rangeBytes });
}

// DOM-range anchors: quads in PDF user space from a real Range over the real text layer
function quadsFromRange(range, pageEl, viewport) {
  const base = pageEl.getBoundingClientRect(); const quads = [];
  for (const r of range.getClientRects()) {
    if (r.width < 0.5 || r.height < 0.5) continue;
    const x1 = r.left - base.left, x2 = r.right - base.left, y1 = r.top - base.top, y2 = r.bottom - base.top;
    quads.push([...viewport.convertToPdfPoint(x1, y1), ...viewport.convertToPdfPoint(x2, y1), ...viewport.convertToPdfPoint(x1, y2), ...viewport.convertToPdfPoint(x2, y2)]);
  }
  return quads;
}
function rangeOfQuote(pageEl, quote) {
  const w = document.createTreeWalker(pageEl.querySelector('.textLayer'), NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) { const k = n.data.indexOf(quote); if (k >= 0) { const r = document.createRange(); r.setStart(n, k); r.setEnd(n, k + quote.length); return r; } }
  return null;
}
const bbox = (pts) => { const xs = [], ys = []; for (const q of pts) for (let i = 0; i < 8; i += 2) { xs.push(q[i]); ys.push(q[i + 1]); } return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; };
async function settled(i) { // wait until page i is fully rendered for the CURRENT scale and rotation
  for (let k = 0; k < 600; k++) { const v = state.views.get(i); if (v && v.done && v.key === state.scale + '|' + state.rotation) return v; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error('page ' + i + ' never settled');
}
async function anchorTest(pageIndex) {
  const out = { cases: [], reRender: null };
  state.scale = 1; state.rotation = 0; sizePlaceholders(); scroller.scrollTop = 8 + pageIndex * (state.cssH + GAP); updateVisible(); await nextFrame(); updateVisible(); let v = await settled(pageIndex); let el = pagesEl.children[pageIndex];
  const QUOTE = 'quick brown';
  const range = rangeOfQuote(el, QUOTE); if (!range) { post({ t: 'anchorDone', error: 'quote not in text layer' }); return; }
  const anchor = { v: 1, pageIndex, quote: range.toString(), quads: quadsFromRange(range, el, v.viewport) };
  out.anchor = anchor;
  for (const scale of [0.75, 1, 1.5, 2.5]) for (const rotation of [0, 90, 180, 270]) {
    state.scale = scale; state.rotation = rotation; sizePlaceholders(); scroller.scrollTop = 8 + pageIndex * (state.cssH + GAP); updateVisible(); v = await settled(pageIndex); el = pagesEl.children[pageIndex];
    const expected = bbox(anchor.quads.map((q) => { const o = []; for (let i = 0; i < 8; i += 2) o.push(...v.viewport.convertToViewportPoint(q[i], q[i + 1])); return o; }));
    const r2 = rangeOfQuote(el, QUOTE); const base = el.getBoundingClientRect(); const rr = r2.getBoundingClientRect();
    const truth = [rr.left - base.left, rr.top - base.top, rr.right - base.left, rr.bottom - base.top];
    const err = Math.max(...expected.map((e, k) => Math.abs(e - truth[k])));
    post({ t: 'case', scale, rotation, expected, truth, vw: v.viewport.width, vh: v.viewport.height, elw: el.style.width, tlw: el.querySelector('.textLayer').style.cssText.slice(0, 160), span: (el.querySelector('.textLayer span') || {}).style && el.querySelector('.textLayer span').style.cssText.slice(0, 160) });
    out.cases.push({ scale, rotation, maxEdgeErrPx: +err.toFixed(2), expected: expected.map((n) => +n.toFixed(1)), truth: truth.map((n) => +n.toFixed(1)) });
  }
  // survives a re-render: drop the DOM for the page and rebuild; re-resolve by the stored quote + quads
  state.scale = 1; state.rotation = 0; sizePlaceholders(); for (const k of [...state.views.keys()]) await unrenderPage(k, true); updateVisible(); v = await settled(pageIndex); el = pagesEl.children[pageIndex];
  const again = rangeOfQuote(el, anchor.quote); const q2 = quadsFromRange(again, el, v.viewport);
  const b1 = bbox(anchor.quads), b2 = bbox(q2); out.reRender = { quoteFound: !!again, maxErrUserSpacePt: +Math.max(...b1.map((e, k) => Math.abs(e - b2[k]))).toFixed(3) };
  // hold a rotated, zoomed state with the anchor drawn over the CANVAS text (independent of the text layer) for a screenshot
  state.scale = 0.5; state.rotation = 90; sizePlaceholders(); for (const k of [...state.views.keys()]) await unrenderPage(k, true); scroller.scrollTop = 8 + pageIndex * (state.cssH + GAP); updateVisible(); v = await settled(pageIndex); el = pagesEl.children[pageIndex];
  const ov = document.createElement('div'); ov.id = 'anchor-overlay'; el.appendChild(ov);
  for (const q of anchor.quads) { const p = []; for (let i = 0; i < 8; i += 2) p.push(v.viewport.convertToViewportPoint(q[i], q[i + 1])); const xs = p.map((a) => a[0]), ys = p.map((a) => a[1]); const d = document.createElement('div'); d.style.cssText = 'position:absolute;z-index:5;background:rgba(255,220,0,.45);outline:1px solid #f00;left:' + Math.min(...xs) + 'px;top:' + Math.min(...ys) + 'px;width:' + (Math.max(...xs) - Math.min(...xs)) + 'px;height:' + (Math.max(...ys) - Math.min(...ys)) + 'px'; ov.appendChild(d); }
  post({ t: 'anchorDone', ...out });
}

function onMessage(ev) {
  let m; try { m = JSON.parse(ev.data); } catch { return; }
  switch (m.t) {
    case 'open': openDocument(m); break;
    case 'data': if (rangeTransport) { rangeTransport.onDataRange(m.begin, b64ToBytes(m.b64)); } break;
    case 'chunk': { const u = b64ToBytes(m.b64); pushBuf.set(u, m.offset); pushGot += u.length; if (pushGot >= pushBuf.length) { post({ t: 'pushed', ms: Math.round(performance.now() - state.openAt) }); load({ data: pushBuf, isEvalSupported: false, verbosity: 0, useWorkerFetch: false }); } break; }
    case 'scrollAll': scrollAll(m.stepMs || 0); break;
    case 'anchorTest': anchorTest(m.page || 0); break;
    case 'lockdown': { const res = {}; const tryFetch = (name, url) => fetch(url).then((r) => { res[name] = 'NOT BLOCKED status ' + r.status; }).catch((e) => { res[name] = 'blocked: ' + e.message; });
      Promise.all([tryFetch('other-origin', 'https://example.com/x'), tryFetch('blob-origin', 'https://pdf-blob.invalid/doc.pdf?b=0&e=9'), tryFetch('file', 'file:///data/user/0/top.dudetools.preview/files/spike/big500.pdf'), tryFetch('content', 'content://media/external/file/1'),
        new Promise((r) => { const x = new XMLHttpRequest(); x.open('GET', 'https://example.com/y'); x.onload = () => { res.xhr = 'NOT BLOCKED'; r(); }; x.onerror = () => { res.xhr = 'blocked'; r(); }; try { x.send(); } catch (e) { res.xhr = 'blocked: ' + e.message; r(); } }),
        new Promise((r) => { const i = new Image(); i.onload = () => { res.img = 'NOT BLOCKED'; r(); }; i.onerror = () => { res.img = 'blocked'; r(); }; i.src = 'https://example.com/a.png'; })]).then(() => post({ t: 'lockdown', res })); break; }
    case 'probe': post({ t: 'probe', csp: [...document.querySelectorAll('meta[http-equiv]')].map((x) => x.content), ua: navigator.userAgent, dpr: window.devicePixelRatio, mem: performance.memory ? performance.memory.usedJSHeapSize : null, pdfjs: pdfjsLib.version }); break;
  }
}
window.addEventListener('message', onMessage); document.addEventListener('message', onMessage);
post({ t: 'ready', loadMs: Math.round(performance.now() - T0), pdfjs: pdfjsLib.version });
