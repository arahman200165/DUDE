import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { Value } from 'typebox/value';
import { HUB_API_PREFIX, SYNC_WIRE_CATEGORY_IDS, SaveSphereAnnotationLayer, saveSphereAnnotationLayerPath, saveSphereReplicaAnnotationLayerPath, wireCategoryFlags } from '@dude-devtools/contracts/hub';
import { captureUpdates, updateToBase64 } from '@dude-devtools/savesphere-doc';
import { AnnotationLayer } from '@dude-devtools/savesphere-pdf/annotations';
import { pdfAnnotationsDocId } from '@dude-devtools/savesphere';
import { enrolled, newDevice } from './device-test-helpers.js';
import type { ApiResult } from './auth-test-helpers.js';
import { MIB, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * The annotation-layer routes (32-SS4, Milestone 976, PD-218, PD-226) against the real Hub over a real savesphere.db: the owner route and the device (replica) route get or create the layer of a
 * PDF attachment, the layer's document syncs by `docId` through the document routes, its comment text reaches the search index as an `annotation` passage with a page anchor, and the PDF's
 * bytes and attachment row are never touched. The store, the indexer and the model are specced in `savesphere/docs/` and `packages/savesphere-pdf`.
 */
const B = '/savesphere';
const R = '/savesphere/replica';
let hub: UploadHub;
/** The test client prefixes `/api/v1` itself; the contract helpers return the full path. */
const layerPath = (itemId: string, attachmentId: string): string => `${B}/items/${itemId}/attachments/${attachmentId}/annotation-layer`;
const replicaLayerPath = (itemId: string, attachmentId: string): string => `${R}/items/${itemId}/attachments/${attachmentId}/annotation-layer`;
beforeAll(async () => { hub = await startUploadHub({ saveSphere: true, rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 }, read: { perMinute: 6_000_000, burst: 1_000_000 } } }); });
afterAll(async () => { await hub.close(); });

const owner = (method: string, path: string, body?: unknown): Promise<ApiResult> =>
  hub.call(method, path, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) });
const ownerOk = async (method: string, path: string, body?: unknown, status = 200): Promise<any> => {
  const res = await owner(method, path, body);
  expect(res.status, `${method} ${path} ${res.raw.body.slice(0, 300)}`).toBe(status);
  return res.json;
};
const reasonOf = (res: ApiResult): unknown => (res.json as { error?: { reason?: string } }).error?.reason;
const auditRows = (event: string): Array<{ actor_kind: string; actor_id: string | null; detail_json: string }> =>
  hub.hub.hub.db.prepare('SELECT actor_kind, actor_id, detail_json FROM audit_events WHERE event = ? ORDER BY seq').all(event) as Array<{ actor_kind: string; actor_id: string | null; detail_json: string }>;

async function uploaded(payload: Uint8Array, meta: { name?: string; mime?: string } = {}): Promise<string> {
  const created = await hub.create({ size: payload.length, chunkSize: MIB, ...meta });
  expect(created.status, created.raw.body).toBe(201);
  const id = created.json.uploadId as string;
  expect((await hub.put(id, 0, payload)).status).toBe(200);
  expect((await hub.complete(id)).status).toBe(200);
  return id;
}
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A note with one attachment of the given type; returns the ids and the blob hash the attachment row holds. */
async function noteWith(mediaType: string, content: string): Promise<{ itemId: string; attachmentId: string; sha256: string }> {
  const item = await ownerOk('POST', `${B}/items`, { type: 'note', title: 'Has a file' }, 201);
  const uploadId = await uploaded(bytes(content), { name: 'a.pdf', mime: mediaType });
  const attachment = await ownerOk('POST', `${B}/items/${item.id}/attachments`, { uploadId, mediaType, name: 'a.pdf' }, 201);
  return { itemId: item.id as string, attachmentId: attachment.id as string, sha256: attachment.sha256 as string };
}

interface Dev { id: string; token: string; call(method: string, path: string, body?: unknown): Promise<ApiResult> }
async function confirmedDevice(): Promise<Dev> {
  const sim = newDevice();
  const { token } = await enrolled(hub, hub.owner, sim);
  const dev: Dev = { id: sim.deviceId, token, call: (method, path, body) => hub.call(method, path, { bearer: token, noOrigin: true, ...(body === undefined ? {} : { body }) }) };
  const flags = wireCategoryFlags({ ...Object.fromEntries(SYNC_WIRE_CATEGORY_IDS.map((id) => [id, false])), savesphere: true });
  expect((await dev.call('PUT', '/sync/state', { cursor: 0, pending: 0, quarantined: 0, conflicts: 0, stranded: 0, categories: flags, lastSyncAt: null })).status).toBe(200);
  expect((await dev.call('POST', `${R}/enable`, {})).status).toBe(200);
  expect((await dev.call('POST', `${R}/confirm`, {})).status).toBe(200);
  return dev;
}

describe('the owner route', () => {
  it('has the contract helpers name the routes the Hub registers', () => {
    expect(saveSphereAnnotationLayerPath('i1', 'a1')).toBe(`${HUB_API_PREFIX}${layerPath('i1', 'a1')}`);
    expect(saveSphereReplicaAnnotationLayerPath('i1', 'a1')).toBe(`${HUB_API_PREFIX}${replicaLayerPath('i1', 'a1')}`);
  });

  it('gets or creates the layer of a PDF attachment, idempotently, and audits the creation once', async () => {
    const { itemId, attachmentId, sha256 } = await noteWith('application/pdf', '%PDF-1.4 one');
    const before = auditRows('savesphere.annotation-layer-created').length;
    const first = await owner('POST', layerPath(itemId, attachmentId));
    expect(first.status, first.raw.body).toBe(200);
    expect(Value.Check(SaveSphereAnnotationLayer, first.json)).toBe(true);
    expect(first.json).toEqual({ itemId, attachmentId, docId: pdfAnnotationsDocId(attachmentId, sha256), sourceSha256: sha256, created: true });
    const second = await owner('POST', layerPath(itemId, attachmentId));
    expect(second.json).toEqual({ ...first.json, created: false });
    const rows = auditRows('savesphere.annotation-layer-created');
    expect(rows).toHaveLength(before + 1);
    const row = rows.at(-1)!;
    expect(row.actor_kind).toBe('owner');
    expect(JSON.parse(row.detail_json)).toEqual({ itemId, attachmentId, docId: first.json.docId });
    expect(hub.sdb.db.prepare('SELECT doc_id, item_id, attachment_id, source_sha256 FROM pdf_annotation_layers WHERE doc_id = ?').get(first.json.docId)).toEqual({ doc_id: first.json.docId, item_id: itemId, attachment_id: attachmentId, source_sha256: sha256 });
  });

  it('refuses what is not a PDF of that item: 409 unsupported-type, 404 for a missing, foreign or trashed attachment', async () => {
    const pdf = await noteWith('application/pdf', '%PDF-1.4 two');
    const text = await noteWith('text/plain', 'plain');
    const unsupported = await owner('POST', layerPath(text.itemId, text.attachmentId));
    expect([unsupported.status, reasonOf(unsupported)]).toEqual([409, 'unsupported-type']);
    expect((await owner('POST', layerPath(pdf.itemId, 'missing-attachment'))).status).toBe(404);
    expect((await owner('POST', layerPath(text.itemId, pdf.attachmentId))).status).toBe(404); // another item's attachment
    expect((await owner('POST', layerPath('missing-item', pdf.attachmentId))).status).toBe(404);
    await ownerOk('POST', `${B}/items/${pdf.itemId}/attachments/${pdf.attachmentId}/trash`);
    expect((await owner('POST', layerPath(pdf.itemId, pdf.attachmentId))).status).toBe(404);
  });

  it('refuses an anonymous caller (401) and a device token (403)', async () => {
    const { itemId, attachmentId } = await noteWith('application/pdf', '%PDF-1.4 three');
    const anonymous = await hub.call('POST', layerPath(itemId, attachmentId), { noOrigin: true });
    expect(anonymous.status).toBe(401);
    const dev = await confirmedDevice();
    expect((await dev.call('POST', layerPath(itemId, attachmentId))).status).toBe(403);
  });

  it('syncs the layer\'s document by docId, indexes its comment as an annotation passage with the page, and never touches the PDF', async () => {
    const { itemId, attachmentId, sha256 } = await noteWith('application/pdf', '%PDF-1.4 four');
    const layer = (await owner('POST', layerPath(itemId, attachmentId))).json as SaveSphereAnnotationLayer;
    const doc = `?docId=${encodeURIComponent(layer.docId)}`;
    const empty = await ownerOk('GET', `${B}/items/${itemId}/doc${doc}`);
    expect(empty).toMatchObject({ docId: layer.docId, kind: 'pdf-annotations', seq: 0 });

    const client = new Y.Doc();
    const annotations = new AnnotationLayer(client, { newId: () => 'note1' });
    const updates = captureUpdates(client, () => { annotations.addComment({ pageIndex: 6, target: { point: [20, 30] }, text: 'zymurgy reference for the appendix' }); });
    const pushed = await ownerOk('POST', `${B}/items/${itemId}/doc/updates${doc}`, { updates: updates.map((update) => ({ update: updateToBase64(update) })) });
    expect(pushed.results).toEqual([{ seq: 1, duplicate: false }]);
    expect((await ownerOk('GET', `${B}/items/${itemId}/doc/updates${doc}&afterSeq=0`)).updates).toHaveLength(1);
    // The other documents of the item are untouched: a foreign doc id is 404.
    expect((await owner('GET', `${B}/items/${itemId}/doc?docId=${encodeURIComponent(pdfAnnotationsDocId('nope', sha256))}`)).status).toBe(404);

    // The Hub indexes the comment after its quiet window; poll the search route instead of waiting a fixed time.
    let hit: { item: { id: string }; snippet: { blockId: string; kind: string } | null } | undefined;
    for (let i = 0; i < 60 && hit === undefined; i += 1) {
      const found = await ownerOk('GET', `${B}/search?q=zymurgy`);
      hit = (found.results as Array<{ item: { id: string }; snippet: { blockId: string; kind: string } | null }>)[0];
      if (hit === undefined) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(hit?.item.id).toBe(itemId);
    expect(hit?.snippet).toMatchObject({ blockId: 'p6.note1', kind: 'annotation' });

    // The PDF and its attachment row are exactly as uploaded.
    expect(hub.sdb.db.prepare('SELECT blob_sha256 FROM attachments WHERE id = ?').get(attachmentId)).toEqual({ blob_sha256: sha256 });
    expect(hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM blobs WHERE sha256 = ?').get(sha256)).toEqual({ n: 1 });
  });
});

describe('the replica route', () => {
  it('gets or creates the same layer for a confirmed device and audits it with the device as the actor', async () => {
    const dev = await confirmedDevice();
    const { itemId, attachmentId, sha256 } = await noteWith('application/pdf', '%PDF-1.4 five');
    const res = await dev.call('POST', replicaLayerPath(itemId, attachmentId));
    expect(res.status, res.raw.body).toBe(200);
    expect(res.json).toEqual({ itemId, attachmentId, docId: pdfAnnotationsDocId(attachmentId, sha256), sourceSha256: sha256, created: true });
    expect((await dev.call('POST', replicaLayerPath(itemId, attachmentId))).json.created).toBe(false);
    // The owner route answers the same layer (it exists now).
    expect((await owner('POST', layerPath(itemId, attachmentId))).json).toMatchObject({ docId: res.json.docId, created: false });
    const row = auditRows('savesphere.annotation-layer-created').find((r) => (JSON.parse(r.detail_json) as { attachmentId: string }).attachmentId === attachmentId)!;
    expect([row.actor_kind, row.actor_id]).toEqual(['device', dev.id]);
    // The device syncs the layer's document by docId through the replica document routes.
    const state = await dev.call('GET', `${R}/items/${itemId}/doc?docId=${encodeURIComponent(res.json.docId)}`);
    expect(state.json).toMatchObject({ docId: res.json.docId, kind: 'pdf-annotations', seq: 0 });
  });

  it('answers a missing attachment, a non-PDF and an unknown item as the owner route does', async () => {
    const dev = await confirmedDevice();
    const text = await noteWith('text/plain', 'plain');
    const unsupported = await dev.call('POST', replicaLayerPath(text.itemId, text.attachmentId));
    expect([unsupported.status, reasonOf(unsupported)]).toEqual([409, 'unsupported-type']);
    expect((await dev.call('POST', replicaLayerPath(text.itemId, 'missing'))).status).toBe(404);
    expect((await dev.call('POST', replicaLayerPath('no-such-item', 'missing'))).status).toBe(404);
  });
});
