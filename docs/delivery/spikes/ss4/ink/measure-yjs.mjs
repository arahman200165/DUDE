// Yjs state/update measurements for the ink store (PD-161 ceilings: state 4 MiB, update 256 KiB; PD-217 transactions <= 64 KiB).
import * as Y from 'yjs';
import { writeFileSync, mkdirSync } from 'node:fs';
import { InkStore, packStrokeData } from './src/store.ts';
import { Rng } from './src/rng.ts';
import { loadFixture } from './src/fixture.ts';

mkdirSync('out', { recursive: true });
const KiB = 1024, MiB = KiB * 1024;
const fmt = (n) => (n >= MiB ? (n / MiB).toFixed(2) + ' MiB' : n >= KiB ? (n / KiB).toFixed(1) + ' KiB' : n + ' B');
const state = (doc) => Y.encodeStateAsUpdate(doc).byteLength;
const stateV2 = (doc) => Y.encodeStateAsUpdateV2(doc).byteLength;
const R = {};
const log = (k, v) => { R[k] = v; console.log(k.padEnd(46), typeof v === 'object' ? JSON.stringify(v) : v); };

function structCensus(doc) {
  const c = { items: 0, gc: 0, deletedItems: 0, byContent: {} };
  for (const [, structs] of doc.store.clients) for (const s of structs) {
    if (s.constructor.name === 'GC') { c.gc++; continue; }
    c.items++;
    if (s.deleted) c.deletedItems++;
    const k = s.content.constructor.name + (s.deleted ? '(deleted)' : '');
    c.byContent[k] = (c.byContent[k] || 0) + 1;
  }
  return c;
}

// ---------- 1. one dense page: layouts ----------
const { strokes: page } = loadFixture('dense-page');
const blobs = page.map((s) => packStrokeData(s));
const blobBytes = blobs.reduce((a, b) => a + b.length, 0);
log('page.strokes', page.length);
log('page.pointBlobBytes (sum of d)', blobBytes);

function build(layout, perTxn, gc = true) {
  const doc = new Y.Doc({ gc });
  doc.clientID = 4242;
  const m = doc.getMap('ink');
  const put = (s, i) => {
    if (layout === 'nested-map') { const e = new Y.Map(); e.set('d', blobs[i]); m.set(s.id, e); }
    else if (layout === 'any-object') m.set(s.id, { d: blobs[i] });
    else m.set(s.id, blobs[i]);
  };
  if (perTxn) page.forEach((s, i) => doc.transact(() => put(s, i)));
  else doc.transact(() => page.forEach(put));
  return doc;
}
for (const layout of ['nested-map', 'any-object', 'bytes-direct']) {
  for (const perTxn of [true, false]) {
    const doc = build(layout, perTxn);
    const s = state(doc);
    log(`page.state[${layout}, ${perTxn ? 'txn per stroke' : 'one txn'}]`, { v1: s, v2: stateV2(doc), overheadPerStroke: +((s - blobBytes) / page.length).toFixed(1), pct4MiB: +((s / (4 * MiB)) * 100).toFixed(2) });
  }
}
// with a colour and a transform on every stroke (worst case for the nested-map layout)
{
  const doc = new Y.Doc(); doc.clientID = 1;
  const store = new InkStore(doc);
  page.forEach((s) => store.add(s));
  const base = state(doc);
  store.transform(page.map((s) => s.id), [1, 0, 0, 1, 12.5, -3.25]);
  const moved = state(doc);
  store.recolour(page.map((s) => s.id), '#ff8800');
  const recol = state(doc);
  log('page.state[InkStore: base]', base);
  log('page.state[after moving ALL strokes once]', { bytes: moved, delta: moved - base, perStroke: +((moved - base) / page.length).toFixed(1) });
  log('page.state[after recolouring ALL strokes]', { bytes: recol, delta: recol - moved });
  store.transform(page.map((s) => s.id), [1, 0, 0, 1, 1, 1]);
  log('page.state[after moving ALL a 2nd time]', state(doc));
}

// ---------- 2. 20-page heavy note ----------
const { strokes: note } = loadFixture('big-note20');
const noteBlobs = note.map((s) => packStrokeData(s));
const noteBlobBytes = noteBlobs.reduce((a, b) => a + b.length, 0);
log('note20.strokes', note.length);
log('note20.points', note.reduce((a, s) => a + s.points.length, 0));
log('note20.pointBlobBytes', noteBlobBytes);
function buildNote(containers, gc = true) {
  const doc = new Y.Doc({ gc }); doc.clientID = 7;
  const maps = new Map();
  const t0 = performance.now();
  // one transaction per stroke (as the editor writes them) - the slow-but-honest way
  note.forEach((s, i) => {
    const name = containers === 1 ? 'ink' : `ink:p${s.page}`;
    let m = maps.get(name); if (!m) { m = doc.getMap(name); maps.set(name, m); }
    doc.transact(() => { const e = new Y.Map(); e.set('d', noteBlobs[i]); m.set(s.id, e); });
  });
  return { doc, ms: performance.now() - t0 };
}
let big;
for (const containers of [1, 20]) {
  const { doc, ms } = buildNote(containers);
  const t0 = performance.now(); const enc = Y.encodeStateAsUpdate(doc); const encMs = performance.now() - t0;
  const t1 = performance.now(); const d2 = new Y.Doc(); Y.applyUpdate(d2, enc); const loadMs = performance.now() - t1;
  const v2 = stateV2(doc);
  log(`note20.state[${containers} container(s)]`, { v1: enc.byteLength, v1MiB: +(enc.byteLength / MiB).toFixed(3), v2, v2MiB: +(v2 / MiB).toFixed(3), pctOf4MiB_v1: +((enc.byteLength / (4 * MiB)) * 100).toFixed(1), buildMs: +ms.toFixed(0), encodeMs: +encMs.toFixed(0), loadMs: +loadMs.toFixed(0), overheadPerStroke: +((enc.byteLength - noteBlobBytes) / note.length).toFixed(1) });
  if (containers === 1) big = doc;
}

// ---------- 3. erase 50% and GC ----------
function eraseHalf(doc, containerName, gcLabel) {
  const m = doc.getMap(containerName);
  const rng = new Rng(99);
  const ids = Array.from(m.keys());
  const victims = ids.filter(() => rng.next() < 0.5);
  const before = state(doc);
  const beforeV2 = stateV2(doc);
  const t0 = performance.now();
  for (const id of victims) doc.transact(() => m.delete(id)); // one erase gesture per stroke
  const ms = performance.now() - t0;
  const after = state(doc);
  const afterV2 = stateV2(doc);
  // squash: a fresh doc holding only the survivors (what a Hub compaction would produce; loses history/offline-merge ability)
  const fresh = new Y.Doc(); fresh.clientID = 8;
  const fm = fresh.getMap(containerName);
  fresh.transact(() => { for (const id of m.keys()) { const e = new Y.Map(); e.set('d', m.get(id).get('d')); fm.set(id, e); } });
  const squashed = state(fresh);
  const survivorBlob = Array.from(m.keys()).reduce((a, id) => a + m.get(id).get('d').length, 0);
  log(`erase50[${gcLabel}]`, { erased: victims.length, survivors: m.size, before, after, afterV2, deltaPct: +(((after - before) / before) * 100).toFixed(1), survivorBlobBytes: survivorBlob, squashedFreshDoc: squashed, tombstoneOverheadPerErasedStroke: +((after - squashed) / victims.length).toFixed(1), eraseMs: +ms.toFixed(0), census: structCensus(doc) });
  return doc;
}
eraseHalf(big, 'ink', 'gc=true, 1 container');
{ // same with gc disabled for contrast
  const { doc } = buildNote(1, false);
  eraseHalf(doc, 'ink', 'gc=false (contrast)');
}
// erase the same by a single transaction (e.g. a lasso erase of half the page)
{
  const { doc } = buildNote(20);
  const m = doc.getMap('ink:p3');
  const before = state(doc);
  const ids = Array.from(m.keys()).filter((_, i) => i % 2 === 0);
  doc.transact(() => ids.forEach((id) => m.delete(id)));
  log('erase50 of page 3 only, one transaction', { erased: ids.length, before, after: state(doc), deltaBytes: state(doc) - before });
}

// ---------- 4. update sizes ----------
function captureOne(fn) { const doc = new Y.Doc(); doc.clientID = 55; const ups = []; doc.on('update', (u) => ups.push(u)); fn(doc); return ups; }
const longest = note.reduce((a, s) => (s.points.length > a.points.length ? s : a), note[0]);
const medianStroke = [...note].sort((a, b) => a.points.length - b.points.length)[note.length >> 1];
for (const [label, s] of [['median', medianStroke], ['longest', longest]]) {
  const ups = captureOne((doc) => new InkStore(doc).add({ ...s, id: s.id }));
  log(`update.add one stroke (${label}, ${s.points.length} pts)`, { bytes: ups[0].length, blobBytes: packStrokeData(s).length });
}
{
  // a very long single stroke: 60 s of continuous writing at 240 Hz (14,400 points)
  const rng = new Rng(3); const pts = []; let x = 100, y = 100;
  for (let i = 0; i < 14400; i++) { x += rng.gauss() * 1.2 + 0.5; y += rng.gauss() * 1.2; pts.push({ x, y, t: Math.round(i * 4.1667), pressure: 0.5 + 0.1 * rng.gauss(), tilt: 0.7, orientation: 3.9 }); }
  const s = { id: 'longlongID01', tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 0, points: pts };
  const ups = captureOne((doc) => new InkStore(doc).add(s));
  log('update.add one 60 s / 14,400-point stroke (random walk)', { bytes: ups[0].length, bytesPerPoint: +(ups[0].length / 14400).toFixed(2) });
}
// batch ops on 500 strokes of the heavy note
const pick500 = note.slice(1000, 1500);
const base = new Y.Doc(); base.clientID = 66;
const bs = new InkStore(base); bs.addMany(pick500);
const ids500 = pick500.map((s) => s.id);
const sync1 = (doc) => { const d = new Y.Doc(); Y.applyUpdate(d, Y.encodeStateAsUpdate(base)); d.clientID = 67; return d; };
for (const [label, fn] of [
  ['lasso move 500 (6-number matrix)', (st) => st.transform(ids500, [1, 0, 0, 1, 37.5, -12.25], false)],
  ['lasso move 500 (translate-only [e,f])', (st) => st.transform(ids500, [1, 0, 0, 1, 37.5, -12.25], true)],
  ['lasso rotate+scale 500 (general matrix)', (st) => st.transform(ids500, [0.9659258, 0.2588190, -0.2588190, 0.9659258, 113.123, 77.456], false)],
  ['recolour 500', (st) => st.recolour(ids500, '#ff8800')],
  ['erase 500 (whole strokes)', (st) => st.erase(ids500)],
]) {
  const doc = sync1(); const ups = []; doc.on('update', (u) => ups.push(u));
  fn(new InkStore(doc));
  log(`update.${label}`, { bytes: ups[0].length, pctOf256KiB: +((ups[0].length / (256 * KiB)) * 100).toFixed(1), within64KiB: ups[0].length <= 64 * KiB });
}
{ // paste/import: strokes per transaction at the 64 KiB and 256 KiB marks
  const sizes = [];
  for (const n of [50, 100, 200, 400, 800, 1600]) {
    const doc = new Y.Doc(); doc.clientID = 68; const ups = []; doc.on('update', (u) => ups.push(u));
    new InkStore(doc).addMany(note.slice(0, n));
    sizes.push({ strokes: n, bytes: ups[0].length });
  }
  log('update.add N strokes in ONE transaction', sizes);
  const per = sizes[sizes.length - 1].bytes / sizes[sizes.length - 1].strokes;
  log('derived: strokes per transaction at 64 KiB / 256 KiB', { at64KiB: Math.floor((64 * KiB) / per), at256KiB: Math.floor((256 * KiB) / per), bytesPerStrokeInUpdate: +per.toFixed(1) });
}

// ---------- 5. limit derivation ----------
const perStrokeState = (state(build('nested-map', true)) / page.length);
const perPage = state(build('nested-map', true));
log('derived.statePerDensePage (one container)', perPage);
log('derived.statePerStroke (avg, dense text)', +perStrokeState.toFixed(1));
writeFileSync('out/yjs-measure.json', JSON.stringify(R, null, 1));
