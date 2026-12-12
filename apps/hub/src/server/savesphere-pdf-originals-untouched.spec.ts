import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { SYNC_WIRE_CATEGORY_IDS, wireCategoryFlags } from '@dude-devtools/contracts/hub';
import { captureUpdates, updateToBase64 } from '@dude-devtools/savesphere-doc';
import { AnnotationLayer } from '@dude-devtools/savesphere-pdf/annotations';
import { buildFixturePdf } from '../savesphere/processing/pdf-fixtures.js';
import { PDF_EXPORT_KIND } from '../savesphere/pdf-export/export-service.js';
import { enrolled, newDevice } from './device-test-helpers.js';
import type { ApiResult } from './auth-test-helpers.js';
import { MIB, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * Track B suite: the original PDF is never touched (32-SS4, Milestone 982, PD-218, PD-226, PD-227). A real Hub over a real `savesphere.db` and blob store; every annotation path runs against a PDF and the blob's
 * SHA-256 (re-hashed from the stored bytes), size, stored-at time, verification state, attachment row and blob row are compared after EACH step. The blob store's `put` and `delete` are spied: the only blob ever
 * written is the export's new one, never the original, and nothing is ever deleted.
 */
const B = '/savesphere';
const R = '/savesphere/replica';
let hub: UploadHub;
beforeAll(async () => { hub = await startUploadHub({ saveSphere: true, pdfExport: {}, rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 }, read: { perMinute: 6_000_000, burst: 1_000_000 } } }); });
afterAll(async () => { await hub.close(); });

const owner = (method: string, path: string, body?: unknown): Promise<ApiResult> =>
  hub.call(method, path, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) });
const ownerOk = async (method: string, path: string, body?: unknown, status = 200): Promise<any> => {
  const res = await owner(method, path, body);
  expect(res.status, `${method} ${path} ${res.raw.body.slice(0, 300)}`).toBe(status);
  return res.json;
};
async function uploaded(payload: Uint8Array, meta: { name?: string; mime?: string } = {}): Promise<string> {
  const created = await hub.create({ size: payload.length, chunkSize: MIB, ...meta });
  const id = created.json.uploadId as string;
  expect((await hub.put(id, 0, payload)).status).toBe(200);
  expect((await hub.complete(id)).status).toBe(200);
  return id;
}
async function blobBytes(sha256: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of (await hub.blobs.open(sha256)) as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks);
}
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

interface Dev { id: string; call(method: string, path: string, body?: unknown): Promise<ApiResult> }
async function confirmedDevice(): Promise<Dev> {
  const sim = newDevice();
  const { token } = await enrolled(hub, hub.owner, sim);
  const flags = wireCategoryFlags({ ...Object.fromEntries(SYNC_WIRE_CATEGORY_IDS.map((id) => [id, false])), savesphere: true });
  const call: Dev['call'] = (method, path, body) => hub.call(method, path, { bearer: token, noOrigin: true, ...(body === undefined ? {} : { body }) });
  expect((await call('PUT', '/sync/state', { cursor: 0, pending: 0, quarantined: 0, conflicts: 0, stranded: 0, categories: flags, lastSyncAt: null })).status).toBe(200);
  expect((await call('POST', `${R}/enable`, {})).status).toBe(200);
  expect((await call('POST', `${R}/confirm`, {})).status).toBe(200);
  return { id: sim.deviceId, call };
}

/** Everything that identifies the original: bytes, the blob's metadata, its row and its attachment's row. */
async function snapshot(sha256: string, attachmentId: string): Promise<unknown> {
  const stat = await hub.blobs.stat(sha256);
  return {
    hash: sha(await blobBytes(sha256)),
    size: stat?.size,
    storedAt: stat?.storedAt,
    verify: await hub.blobs.verify(sha256),
    blobRow: hub.sdb.db.prepare('SELECT sha256, size, created_at FROM blobs WHERE sha256 = ?').get(sha256),
    attachment: hub.sdb.db.prepare('SELECT blob_sha256, name, media_type, size, role, trashed_at FROM attachments WHERE id = ?').get(attachmentId),
  };
}

let counter = 0;
async function pdfItem(kind: 'file' | 'note'): Promise<{ itemId: string; attachmentId: string; sha256: string; bytes: Buffer; layerDocId: string }> {
  counter += 1;
  const bytes = Buffer.concat([buildFixturePdf({ pages: [{ text: ['Original line one'] }, { text: ['Page two'] }, { text: ['Page three'] }] }), Buffer.from(`\n% track b ${kind} ${counter}\n`)]);
  const uploadId = await uploaded(bytes, { name: `orig-${counter}.pdf`, mime: 'application/pdf' });
  let itemId: string;
  let attachmentId: string;
  if (kind === 'file') {
    const item = await ownerOk('POST', `${B}/items`, { type: 'file', file: { uploadId, mediaType: 'application/pdf', name: `orig-${counter}.pdf` }, title: `Original ${counter}` }, 201);
    itemId = item.id;
    attachmentId = (await ownerOk('GET', `${B}/items/${itemId}/attachments`)).attachments[0].id;
  } else {
    const item = await ownerOk('POST', `${B}/items`, { type: 'note', title: `Note ${counter}` }, 201);
    itemId = item.id;
    attachmentId = (await ownerOk('POST', `${B}/items/${itemId}/attachments`, { uploadId, mediaType: 'application/pdf', name: `orig-${counter}.pdf` }, 201)).id;
  }
  const sha256 = (await ownerOk('GET', `${B}/items/${itemId}/attachments`)).attachments.find((a: { id: string }) => a.id === attachmentId).sha256 as string;
  expect(sha256).toBe(sha(bytes));
  const layer = await ownerOk('POST', `${B}/items/${itemId}/attachments/${attachmentId}/annotation-layer`);
  return { itemId, attachmentId, sha256, bytes, layerDocId: layer.docId };
}

async function runQueued(): Promise<string> {
  const job = hub.queue.claim('spec', { kinds: [PDF_EXPORT_KIND] });
  if (job === undefined) throw new Error('no export job is queued');
  const result = await hub.ss!.pdfExport!.run(job.payload, job.attempt, undefined, job.id);
  expect(hub.queue.complete(job.id, 'spec', result)).toBe(true);
  return job.id;
}

describe.each(['file', 'note'] as const)('the original PDF of a %s item', (kind) => {
  it('is byte-identical after the layer is opened, every annotation kind is added, moved and deleted, the layer syncs to a device, passages are indexed and the copy is exported (default, Flatten and again)', async () => {
    const src = await pdfItem(kind);
    const dev = await confirmedDevice();
    const before = await snapshot(src.sha256, src.attachmentId);
    const put = vi.spyOn(hub.blobs, 'put');
    const del = vi.spyOn(hub.blobs, 'delete');
    const steps: string[] = [];
    const unchanged = async (label: string): Promise<void> => {
      steps.push(label);
      expect(await snapshot(src.sha256, src.attachmentId), `after ${label}`).toEqual(before);
    };
    const docQuery = `?docId=${encodeURIComponent(src.layerDocId)}`;
    const push = async (updates: Uint8Array[], via: 'owner' | 'device' = 'owner'): Promise<void> => {
      const body = { updates: updates.map((update) => ({ update: updateToBase64(update) })) };
      const res = via === 'owner'
        ? await owner('POST', `${B}/items/${src.itemId}/doc/updates${docQuery}`, body)
        : await dev.call('POST', `${R}/items/${src.itemId}/doc/updates${docQuery}`, body);
      expect(res.status, res.raw.body.slice(0, 300)).toBe(200);
    };

    // opening the layer again (owner and device) and reading it
    await ownerOk('POST', `${B}/items/${src.itemId}/attachments/${src.attachmentId}/annotation-layer`);
    expect((await dev.call('POST', `${R}/items/${src.itemId}/attachments/${src.attachmentId}/annotation-layer`)).status).toBe(200);
    expect((await ownerOk('GET', `${B}/items/${src.itemId}/doc${docQuery}`)).kind).toBe('pdf-annotations');
    await unchanged('opening the layer');

    // every kind: three markups with an attached comment, a point comment, a text box and ink on two pages
    const doc = new Y.Doc();
    let n = 0;
    const layer = new AnnotationLayer(doc, { newId: () => `k${(n += 1)}` });
    const ids: Record<string, string> = {};
    await push(captureUpdates(doc, () => {
      ids['hl'] = layer.addMarkup({ kind: 'highlight', anchor: { pageIndex: 0, quads: [[72, 720, 200, 720, 72, 706, 200, 706]], quote: { exact: 'Original', prefix: '', suffix: ' line' } } });
      ids['ul'] = layer.addMarkup({ kind: 'underline', anchor: { pageIndex: 0, quads: [[72, 700, 200, 700, 72, 686, 200, 686]], quote: { exact: 'line', prefix: '', suffix: '' } } });
      ids['so'] = layer.addMarkup({ kind: 'strikeout', anchor: { pageIndex: 1, quads: [[72, 720, 200, 720, 72, 706, 200, 706]], quote: { exact: 'Page', prefix: '', suffix: '' } } });
      ids['c1'] = layer.addComment({ pageIndex: 0, target: { annotationId: ids['hl']! }, text: 'attached comment mentioning quokka' });
      ids['c2'] = layer.addComment({ pageIndex: 1, target: { point: [100, 100] }, text: 'a point comment' });
      ids['tb'] = layer.addTextBox({ pageIndex: 2, rect: { x: 50, y: 300, width: 150, height: 40 }, text: 'text box' });
      layer.pageInk(0).add({ id: 'ink-a', tool: 'pen', brush: 'pressure-pen', size: 2, color: '#d32f2f', startTime: 0, points: [{ x: 50, y: 50, t: 0, pressure: 0.5, tilt: 0, orientation: 0 }, { x: 120, y: 90, t: 8, pressure: 0.5, tilt: 0, orientation: 0 }] });
      layer.pageInk(2).add({ id: 'ink-b', tool: 'highlighter', brush: 'marker', size: 10, color: '#ffeb3b', startTime: 1, points: [{ x: 10, y: 10, t: 0, pressure: 0.5, tilt: 0, orientation: 0 }, { x: 90, y: 10, t: 8, pressure: 0.5, tilt: 0, orientation: 0 }] });
    }));
    await unchanged('adding every annotation kind');

    // moves, edits, a delete, an erase: from the owner and from the device
    await push(captureUpdates(doc, () => {
      layer.move(2, ids['tb']!, [80, 320]);
      layer.resizeTextBox(2, ids['tb']!, [200, 60]);
      layer.setColor(2, ids['tb']!, '#00aa00');
      layer.setText(1, ids['c2']!, 'a point comment, edited');
      layer.delete(1, ids['so']!);
    }));
    await unchanged('moving, resizing, recolouring, editing and deleting');
    await push(captureUpdates(doc, () => { layer.pageInk(0).erase(['ink-a']); layer.addComment({ pageIndex: 2, target: { point: [5, 5] }, text: 'from the device' }); }), 'device');
    await unchanged('a device pushing edits');
    expect((await dev.call('GET', `${R}/items/${src.itemId}/doc${docQuery}`)).json).toMatchObject({ kind: 'pdf-annotations' });
    expect((await dev.call('GET', `${R}/items/${src.itemId}/doc/updates${docQuery}&afterSeq=0`)).status).toBe(200);
    await unchanged('a device pulling the layer');

    // passages: the Hub indexes the comment text into the search index, bounded polling
    let found = false;
    for (let i = 0; i < 60 && !found; i += 1) {
      const res = await ownerOk('GET', `${B}/search?q=quokka`);
      found = (res.results as Array<{ item: { id: string } }>).some((r) => r.item.id === src.itemId);
      if (!found) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(found).toBe(true);
    await unchanged('the passages being indexed');

    // exports: the default copy, Flatten and the repeat (which answers the existing copy and queues nothing)
    const first = await ownerOk('POST', `${B}/items/${src.itemId}/attachments/${src.attachmentId}/export-annotated`, {}, 202);
    await runQueued();
    const status = await ownerOk('GET', `${B}/items/${src.itemId}/attachments/${src.attachmentId}/export-annotated/${first.jobId}`);
    expect(status.state).toBe('done');
    await unchanged('the default export');
    const copy = (await ownerOk('GET', `${B}/items/${status.itemId}/attachments`)).attachments[0] as { sha256: string; id: string };
    expect(copy.sha256).not.toBe(src.sha256);
    expect((await blobBytes(copy.sha256)).subarray(0, src.bytes.length).equals(src.bytes)).toBe(true);

    const flat = await ownerOk('POST', `${B}/items/${src.itemId}/attachments/${src.attachmentId}/export-annotated`, { flatten: true }, 202);
    await runQueued();
    expect((await ownerOk('GET', `${B}/items/${src.itemId}/attachments/${src.attachmentId}/export-annotated/${flat.jobId}`)).state).toBe('done');
    await unchanged('the flattened export');
    const again = await owner('POST', `${B}/items/${src.itemId}/attachments/${src.attachmentId}/export-annotated`, {});
    expect(again.status).toBe(200);
    expect(hub.queue.claim('spec', { kinds: [PDF_EXPORT_KIND] })).toBeUndefined();
    await unchanged('the repeated export');

    // the blob store: the only blobs written are the two exports' new ones, never the original, and nothing was deleted
    const written = await Promise.all(put.mock.results.map((result) => result.value as Promise<{ sha256: string }>));
    expect(written.length).toBeGreaterThanOrEqual(2);
    expect(written.every((blob) => blob.sha256 !== src.sha256)).toBe(true);
    expect(del).not.toHaveBeenCalled();
    expect(steps).toHaveLength(9);
    put.mockRestore();
    del.mockRestore();
  }, 180_000);

  it('a layer is a separate document: the PDF row, its attachment and its blob never gain, lose or rename a thing when the layer is trashed with its item', async () => {
    const src = await pdfItem(kind);
    const before = await snapshot(src.sha256, src.attachmentId);
    const doc = new Y.Doc();
    const layer = new AnnotationLayer(doc, { newId: () => 'only' });
    const updates = captureUpdates(doc, () => { layer.addComment({ pageIndex: 0, target: { point: [1, 1] }, text: 'trash me' }); });
    await ownerOk('POST', `${B}/items/${src.itemId}/doc/updates?docId=${encodeURIComponent(src.layerDocId)}`, { updates: updates.map((update) => ({ update: updateToBase64(update) })) });
    expect(await snapshot(src.sha256, src.attachmentId)).toEqual(before);
    await ownerOk('POST', `${B}/items/${src.itemId}/trash`);
    // trashing moves the item, not the bytes: the blob is still stored, identical and verified (collection is the purge job's business)
    const after = (await snapshot(src.sha256, src.attachmentId)) as { hash: string; size: number; verify: string; blobRow: unknown };
    expect(after).toMatchObject({ hash: (before as { hash: string }).hash, size: (before as { size: number }).size, verify: 'ok' });
    expect(after.blobRow).toEqual((before as { blobRow: unknown }).blobRow);
  }, 60_000);
});
