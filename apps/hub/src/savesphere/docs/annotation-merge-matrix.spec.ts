import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DOC_UPDATE_CEILING_BYTES, captureUpdates } from '@dude-devtools/savesphere-doc';
import { ANNOTATION_LIMITS, AnnotationLayer, annotationInkPages, annotationPassages } from '@dude-devtools/savesphere-pdf/annotations';
import { pdfAnnotationsDocId } from '@dude-devtools/savesphere';
import { createNotesServices } from '../index.js';
import { ANNOTATION_ORDINAL_BASE } from '../processing/derived-passages.js';
import { DocError } from './doc-store.js';
import { MATERIALIZE_QUIET_MS } from './materializer.js';
import { T0, docFixture } from './doc-test-helpers.js';
import type { DocFixture } from './doc-test-helpers.js';

/**
 * Track B suite: the Hub leg of the offline annotation merge (32-SS4, Milestone 982, PD-218, PD-226, PD-161). The Hub is the third replica of a `pdf-annotations` document: the real doc store, its annotation
 * indexer and its log, driven by two client replicas that edit offline, delivered in every order on a fresh Hub each, with duplicates. The model's own rules (delete wins, concurrent adds, ceilings flagged) are in
 * `packages/savesphere-pdf`; this file pins what the Hub does with them: one converged document, a log a replica can rebuild it from, ceilings that are the PD-161 ones (and a layer over the MODEL's limits that
 * is stored, not corrupted), a layer per exact bytes, and passages that follow only the merged state.
 */
const fixtures: DocFixture[] = [];
const make = (options: Parameters<typeof docFixture>[0] = {}): DocFixture => {
  const f = docFixture(options);
  fixtures.push(f);
  return f;
};
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });

const SHA = 'c'.repeat(64);
const SHA2 = 'd'.repeat(64);
const stamp = new Date(T0).toISOString();
const pdf = (f: DocFixture, itemId: string, attachmentId: string, sha = SHA): void => {
  f.db.prepare('INSERT OR IGNORE INTO blobs(sha256, size, created_at) VALUES(?, 3, ?)').run(sha, stamp);
  f.db.prepare("INSERT INTO attachments(id, item_id, blob_sha256, name, media_type, size, role, created_at) VALUES(?, ?, ?, 'a.pdf', 'application/pdf', 3, 'attachment', ?)").run(attachmentId, itemId, sha, stamp);
};
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

const CLIENT = { agent: 1101, android: 2202 } as const;
const quad = (x: number, y: number): number[] => [x, y + 12, x + 100, y + 12, x, y, x + 100, y];
const anchor = (pageIndex: number, exact: string) => ({ pageIndex, quads: [quad(72, 700)], quote: { exact, prefix: '', suffix: '' } });
const stroke = (id: string, x = 10) => ({ id, tool: 'pen' as const, brush: 'pressure-pen' as const, size: 2, color: '#112233', startTime: 5, points: [{ x, y: 5, t: 0, pressure: 0.5, tilt: 0, orientation: 0 }, { x: x + 30, y: 40, t: 8, pressure: 0.5, tilt: 0, orientation: 0 }] });

/** The base layer (one writer), as updates, and a client replica of it. */
function baseUpdates(): { updates: Uint8Array[]; ids: { m1: string; t1: string; c1: string }; state: Uint8Array } {
  const doc = new Y.Doc();
  doc.clientID = 7;
  let n = 0;
  const layer = new AnnotationLayer(doc, { newId: () => `b${(n += 1)}` });
  const ids = { m1: '', t1: '', c1: '' };
  const updates = captureUpdates(doc, () => {
    ids.m1 = layer.addMarkup({ kind: 'highlight', anchor: anchor(0, 'base') });
    ids.c1 = layer.addComment({ pageIndex: 0, target: { annotationId: ids.m1 }, text: 'base comment' });
    ids.t1 = layer.addTextBox({ pageIndex: 0, rect: { x: 10, y: 10, width: 100, height: 30 }, text: 'base box' });
    layer.pageInk(0).add(stroke('s0'));
  });
  return { updates, ids, state: Y.encodeStateAsUpdate(doc) };
}
const BASE = baseUpdates();

function client(role: keyof typeof CLIENT): { layer: AnnotationLayer; edit(run: (layer: AnnotationLayer) => void): Uint8Array[] } {
  const doc = new Y.Doc();
  doc.clientID = CLIENT[role];
  Y.applyUpdate(doc, BASE.state);
  let n = 0;
  const layer = new AnnotationLayer(doc, { newId: () => `${role}${(n += 1)}` });
  return { layer, edit: (run) => captureUpdates(doc, () => run(layer)) };
}

function hubLayer(f: DocFixture, ref: { itemId: string; docId: string }): AnnotationLayer {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, f.store.getState(ref).state);
  return new AnnotationLayer(doc);
}
const canon = (layer: AnnotationLayer): unknown => ({
  list: layer.list(),
  ink: annotationInkPages(layer.doc).map((page) => [page, layer.pageInk(page).snapshot()]),
  passages: annotationPassages(layer.doc),
});

/** A fresh Hub with the item, the PDF attachment, the layer registered and the base applied. */
function hubWithBase(): { f: DocFixture; ref: { itemId: string; docId: string } } {
  const f = make();
  const item = f.note('f1', 'file');
  pdf(f, item, 'at1');
  const ref = { itemId: item, docId: f.store.ensurePdfAnnotationLayer(item, 'at1').docId };
  for (const u of BASE.updates) f.store.applyUpdate(ref, u, 'base');
  return { f, ref };
}

describe('Hub annotation merge: two offline replicas delivered in every order', () => {
  it('an agent and an Android replica edit every kind offline; any order of the events, with duplicates, ends in one document the log rebuilds', () => {
    const agent = client('agent').edit((l) => {
      l.move(0, BASE.ids.t1, [200, 300]);
      l.addMarkup({ kind: 'underline', anchor: anchor(1, 'agent') });
      l.pageInk(0).add(stroke('a-ink', 60));
      l.text(0, BASE.ids.c1)!.insert(0, 'agent: ');
    });
    const android = client('android').edit((l) => {
      l.delete(0, BASE.ids.m1);
      l.setColor(0, BASE.ids.t1, '#00aa00');
      l.addComment({ pageIndex: 2, target: { point: [4, 4] }, text: 'android note' });
      l.pageInk(0).add(stroke('d-ink', 90));
      l.pageInk(0).erase(['s0']);
    });
    const events = [
      { name: 'agent', updates: agent, device: 'dev-agent' },
      { name: 'android', updates: android, device: 'dev-android' },
      { name: 'agent again (duplicate delivery)', updates: agent, device: 'dev-agent' },
    ];
    let expected: unknown;
    for (const order of permutations(events)) {
      const { f, ref } = hubWithBase();
      for (const event of order) for (const u of event.updates) f.store.applyUpdate(ref, u, event.device);
      f.scheduler.advance(MATERIALIZE_QUIET_MS);
      const merged = hubLayer(f, ref);
      const label = order.map((e) => e.name).join(' > ');
      if (expected === undefined) expected = canon(merged);
      else expect(canon(merged), label).toEqual(expected);
      // delete wins over the concurrent text edit of the attached comment; the move and the recolour both survive; both adds are kept; the erase removed the base stroke
      expect(merged.get(0, BASE.ids.m1), label).toBeUndefined();
      expect(merged.get(0, BASE.ids.c1), label).toBeUndefined();
      expect(merged.get(0, BASE.ids.t1), label).toMatchObject({ rect: { x: 200, y: 300 }, color: '#00aa00' });
      expect(merged.list().map((e) => e.kind).sort(), label).toEqual(['comment', 'textbox', 'underline']);
      expect(merged.pageInk(0).ids().sort(), label).toEqual(['a-ink', 'd-ink']);
      // the log a replica pulls from 0 rebuilds exactly the Hub's document, and the duplicate consumed no sequence number
      const pulled = new Y.Doc();
      for (const u of f.store.pullUpdates(ref, 0, 10_000).updates) Y.applyUpdate(pulled, u.update);
      expect(canon(new AnnotationLayer(pulled)), `pull ${label}`).toEqual(canon(merged));
      const seqs = f.store.pullUpdates(ref, 0, 10_000).updates.map((u) => u.seq);
      expect(seqs, label).toEqual(seqs.map((_, i) => i + 1));
    }
  });

  it('the Hub indexes passages only from its own merged state, from every order, and never keeps the deleted comment or a stale body', () => {
    const agent = client('agent').edit((l) => { l.text(0, BASE.ids.t1)!.insert(0, 'agent: '); l.setText(0, BASE.ids.t1, 'agent box text'); });
    const android = client('android').edit((l) => { l.delete(0, BASE.ids.m1); l.addComment({ pageIndex: 3, target: { point: [1, 1] }, text: 'android comment' }); });
    for (const order of [[agent, android], [android, agent]]) {
      const { f, ref } = hubWithBase();
      const services = createNotesServices({ db: f.db, now: () => f.clock.t });
      for (const updates of order) for (const u of updates) f.store.applyUpdate(ref, u, 'dev');
      f.scheduler.advance(MATERIALIZE_QUIET_MS);
      const rows = f.db.prepare('SELECT ordinal, block_id, text FROM doc_blocks WHERE item_id = ? AND ordinal >= ? ORDER BY ordinal').all(ref.itemId, ANNOTATION_ORDINAL_BASE) as Array<{ block_id: string; text: string }>;
      const texts = rows.map((r) => r.text);
      expect(texts).toEqual(expect.arrayContaining(['android comment']));
      expect(texts).not.toContain('base comment');
      expect(texts.some((t) => t.includes('agent box text'))).toBe(true);
      expect(services.search.search({ q: 'android' }).results[0]?.item.id).toBe(ref.itemId);
    }
  });
});

describe('Hub annotation merge: ceilings', () => {
  it('a layer merged past the MODEL\'s per-page ceiling is stored whole (the Hub enforces only the PD-161 ceilings), converges, stays bounded for the indexer, and a replica can still write the deletes that bring it back', () => {
    const a = new Y.Doc();
    a.clientID = 1;
    const b = new Y.Doc();
    b.clientID = 2;
    const fillPage = (doc: Y.Doc, prefix: string, count: number): Uint8Array[] => captureUpdates(doc, () => doc.transact(() => {
      const map = doc.getMap<Y.Map<unknown>>('annot:0');
      for (let i = 0; i < count; i += 1) {
        const e = new Y.Map<unknown>();
        e.set('k', 'comment');
        e.set('o', [1, 1]);
        const body = new Y.Text();
        e.set('b', body);
        map.set(`${prefix}${i}`, e as Y.Map<unknown>);
        body.insert(0, `c ${prefix}${i}`);
      }
    }));
    const ua = fillPage(a, 'a', 300);
    const ub = fillPage(b, 'b', 300);
    for (const order of [[ua, ub], [ub, ua]]) {
      const f = make();
      const item = f.note('f1', 'file');
      pdf(f, item, 'at1');
      const ref = { itemId: item, docId: f.store.ensurePdfAnnotationLayer(item, 'at1').docId };
      for (const updates of order) for (const u of updates) f.store.applyUpdate(ref, u, 'dev');
      f.scheduler.advance(MATERIALIZE_QUIET_MS);
      const layer = hubLayer(f, ref);
      expect(layer.status().maxPageAnnotations).toBe(600);
      expect(layer.status().overLimit).toBe(true);
      expect(layer.status().maxPageAnnotations).toBeGreaterThan(ANNOTATION_LIMITS.maxAnnotationsPerPage);
      expect(layer.list(0)).toHaveLength(600);
      const rows = f.db.prepare('SELECT COUNT(*) AS n FROM doc_blocks WHERE item_id = ? AND ordinal >= ?').get(ref.itemId, ANNOTATION_ORDINAL_BASE) as { n: number };
      expect(Number(rows.n)).toBe(600);
      expect(Number(rows.n)).toBeLessThanOrEqual(ANNOTATION_LIMITS.maxPassages);
      // a client deletes 150 of them: the document is back under the model's ceiling
      const fixer = new Y.Doc();
      Y.applyUpdate(fixer, f.store.getState(ref).state);
      const fl = new AnnotationLayer(fixer);
      const ids = fl.list(0).map((e) => e.id).slice(0, 150);
      const updates = captureUpdates(fixer, () => { for (const id of ids) fl.delete(0, id); });
      for (const u of updates) f.store.applyUpdate(ref, u, 'dev');
      expect(hubLayer(f, ref).status().overLimit).toBe(false);
    }
  });

  it('the PD-161 ceilings still hold for a layer: an update over 256 KiB, and a merged state over the limit, are refused with audit rows and the document untouched', () => {
    const f = make({ limits: { stateBytes: 16 * 1024 } });
    const item = f.note('f1', 'file');
    pdf(f, item, 'at1');
    const ref = { itemId: item, docId: f.store.ensurePdfAnnotationLayer(item, 'at1').docId };
    const doc = new Y.Doc();
    const layer = new AnnotationLayer(doc, { newId: (() => { let n = 0; return () => `x${(n += 1)}`; })() });
    const accepted: string[] = [];
    let refused: DocError | undefined;
    for (let i = 0; i < 40 && refused === undefined; i += 1) {
      const updates = captureUpdates(doc, () => { layer.addTextBox({ pageIndex: i, rect: { x: 1, y: 1, width: 10, height: 10 }, text: `${i}`.repeat(600) }); });
      try { for (const u of updates) f.store.applyUpdate(ref, u, 'dev-1'); accepted.push(String(i)); } catch (e) { refused = e as DocError; }
    }
    expect(refused).toBeInstanceOf(DocError);
    expect(refused!.code).toBe('doc-too-large');
    expect(f.audits.at(-1)).toMatchObject({ event: 'savesphere.doc-refused', detail: { reason: 'doc-too-large' } });
    expect(hubLayer(f, ref).list()).toHaveLength(accepted.length);

    const big = new Y.Doc();
    const huge = captureUpdates(big, () => big.transact(() => { const m = big.getMap<unknown>('annot:9'); const e = new Y.Map<unknown>(); e.set('pad', new Uint8Array(DOC_UPDATE_CEILING_BYTES + 10)); m.set('pad', e as Y.Map<unknown>); }))[0]!;
    expect(() => f.store.applyUpdate(ref, huge, 'dev-1')).toThrow(expect.objectContaining({ code: 'update-too-large' }));
    expect(hubLayer(f, ref).list()).toHaveLength(accepted.length);
  });
});

describe('Hub annotation merge: a layer follows exact bytes', () => {
  it('a replaced file (another SHA-256) is another doc_id, registered next to the old one; edits and passages of one never reach the other', () => {
    const f = make();
    const item = f.note('f1', 'file');
    pdf(f, item, 'at1', SHA);
    const first = f.store.ensurePdfAnnotationLayer(item, 'at1');
    expect(first.docId).toBe(pdfAnnotationsDocId('at1', SHA));
    // the attachment's file is replaced: same attachment id, other bytes
    f.db.prepare('INSERT OR IGNORE INTO blobs(sha256, size, created_at) VALUES(?, 3, ?)').run(SHA2, stamp);
    f.db.prepare('UPDATE attachments SET blob_sha256 = ? WHERE id = ?').run(SHA2, 'at1');
    const second = f.store.ensurePdfAnnotationLayer(item, 'at1');
    expect(second.docId).toBe(pdfAnnotationsDocId('at1', SHA2));
    expect(second.docId).not.toBe(first.docId);
    expect(second.created).toBe(true);

    const c = client('agent');
    for (const u of c.edit((l) => { l.addComment({ pageIndex: 0, target: { point: [1, 1] }, text: 'only on the old bytes' }); })) f.store.applyUpdate({ itemId: item, docId: first.docId }, u, 'dev');
    expect(hubLayer(f, { itemId: item, docId: second.docId }).list()).toEqual([]);
    expect(hubLayer(f, { itemId: item, docId: first.docId }).list().length).toBe(1);
    f.scheduler.advance(MATERIALIZE_QUIET_MS);
    // a write addressed to a layer the Hub never registered (another hash) is refused, not created
    expect(() => f.store.applyUpdate({ itemId: item, docId: pdfAnnotationsDocId('at1', 'e'.repeat(64)) }, BASE.updates[0]!, 'dev')).toThrow(expect.objectContaining({ code: 'not-found' }));
    // and another item's document id is refused for this item
    expect(() => f.store.applyUpdate({ itemId: 'someone-else', docId: first.docId }, BASE.updates[0]!, 'dev')).toThrow(DocError);
  });
});
