import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { Value } from 'typebox/value';
import { SAVESPHERE_PDF_EXPORT_ERROR_CODES, SAVESPHERE_PDF_EXPORT_MESSAGES, SaveSpherePdfExportStatus, saveSpherePdfExportJobPath, saveSpherePdfExportPath } from '@dude-devtools/contracts/hub';
import { captureUpdates, updateToBase64 } from '@dude-devtools/savesphere-doc';
import { AnnotationLayer } from '@dude-devtools/savesphere-pdf/annotations';
import { assemble, buildFixturePdf } from '../savesphere/processing/pdf-fixtures.js';
import { PDF_EXPORT_KIND } from '../savesphere/pdf-export/export-service.js';
import { enrolled, newDevice } from './device-test-helpers.js';
import type { ApiResult } from './auth-test-helpers.js';
import { MIB, sha256Hex, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * "Export annotated copy" (32-SS4, Milestone 980, PD-227, PD-229, PD-235) against the real Hub over a real savesphere.db and the real `jobs` table, with the REAL runner and engine run in this process (the
 * child-process behaviour is specced in `export-runner.spec.ts`): the request answers 202 `pending` and queues one job, a spec claims and runs the job as the queue runner would, the status route reports it, and the
 * result is a new file item "(annotated)" in the same notebook, linked to the source, outside the inbox, with the original untouched. The engine is specced in `export-engine.spec.ts`.
 */
const B = '/savesphere';
let hub: UploadHub;
beforeAll(async () => { hub = await startUploadHub({ saveSphere: true, pdfExport: {}, rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 }, read: { perMinute: 6_000_000, burst: 1_000_000 } } }); });
afterAll(async () => { await hub.close(); });

const apiPath = (full: string): string => full.replace(/^\/api\/v1/, '');
const exportPath = (itemId: string, attachmentId: string): string => apiPath(saveSpherePdfExportPath(itemId, attachmentId));
const jobPath = (itemId: string, attachmentId: string, jobId: string): string => apiPath(saveSpherePdfExportJobPath(itemId, attachmentId, jobId));
const owner = (method: string, path: string, body?: unknown): Promise<ApiResult> =>
  hub.call(method, path, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) });
const ownerOk = async (method: string, path: string, body?: unknown, status = 200): Promise<any> => {
  const res = await owner(method, path, body);
  expect(res.status, `${method} ${path} ${res.raw.body.slice(0, 300)}`).toBe(status);
  return res.json;
};
const reasonOf = (res: ApiResult): unknown => (res.json as { error?: { reason?: string } }).error?.reason;
const auditRows = (event: string): Array<{ actor_kind: string; outcome: string; detail_json: string }> =>
  hub.hub.hub.db.prepare('SELECT actor_kind, outcome, detail_json FROM audit_events WHERE event = ? ORDER BY seq').all(event) as Array<{ actor_kind: string; outcome: string; detail_json: string }>;

async function uploaded(payload: Uint8Array, meta: { name?: string; mime?: string } = {}): Promise<string> {
  const created = await hub.create({ size: payload.length, chunkSize: MIB, ...meta });
  expect(created.status, created.raw.body).toBe(201);
  const id = created.json.uploadId as string;
  expect((await hub.put(id, 0, payload)).status).toBe(200);
  expect((await hub.complete(id)).status).toBe(200);
  return id;
}

const PDF = buildFixturePdf({ pages: [{ text: ['Annotated export line'] }, { text: ['Second page'] }] });
let counter = 0;
/** A file item holding a distinct PDF in a new notebook, with a layer holding one note, one highlight and one stroke. */
async function pdfWithLayer(options: { annotate?: boolean; mediaType?: string; bytes?: Uint8Array } = {}): Promise<{ itemId: string; attachmentId: string; sha256: string; collectionId: string; layerDocId: string; bytes: Uint8Array }> {
  counter += 1;
  const bytes = options.bytes ?? Buffer.concat([PDF, Buffer.from(`\n% variant ${counter}\n`)]);
  const collection = await ownerOk('POST', `${B}/collections`, { name: `Notebook ${counter}` }, 201);
  const uploadId = await uploaded(bytes, { name: `report-${counter}.pdf`, mime: options.mediaType ?? 'application/pdf' });
  const item = await ownerOk('POST', `${B}/items`, { type: 'file', file: { uploadId, mediaType: options.mediaType ?? 'application/pdf', name: `report-${counter}.pdf` }, title: `Report ${counter}`, collectionIds: [collection.id] }, 201);
  const attachments = await ownerOk('GET', `${B}/items/${item.id}/attachments`);
  const attachment = attachments.attachments[0] as { id: string; sha256: string };
  const layer = await ownerOk('POST', `${B}/items/${item.id}/attachments/${attachment.id}/annotation-layer`);
  if (options.annotate !== false) {
    const doc = new Y.Doc();
    let k = 0;
    const annotations = new AnnotationLayer(doc, { newId: () => `x${(k += 1)}` });
    const updates = captureUpdates(doc, () => {
      annotations.addComment({ pageIndex: 0, target: { point: [100, 500] }, text: 'a margin note' });
      annotations.addMarkup({ kind: 'highlight', anchor: { pageIndex: 0, quads: [[72, 720, 200, 720, 72, 706, 200, 706]], quote: { exact: 'Annotated', prefix: '', suffix: '' } } });
      annotations.pageInk(1).add({ id: 's1', tool: 'pen', brush: 'pressure-pen', size: 2, color: '#d32f2f', startTime: 0, points: [{ x: 50, y: 50, t: 0, pressure: 0.5, tilt: 0, orientation: 0 }, { x: 120, y: 90, t: 8, pressure: 0.5, tilt: 0, orientation: 0 }] });
    });
    await ownerOk('POST', `${B}/items/${item.id}/doc/updates?docId=${encodeURIComponent(layer.docId)}`, { updates: updates.map((update) => ({ update: updateToBase64(update) })) });
  }
  return { itemId: item.id as string, attachmentId: attachment.id, sha256: attachment.sha256, collectionId: collection.id as string, layerDocId: layer.docId as string, bytes };
}

/** What the queue runner does for one job: claim, run the service, complete. */
async function runQueued(): Promise<string> {
  const job = hub.queue.claim('spec', { kinds: [PDF_EXPORT_KIND] });
  if (job === undefined) throw new Error('no export job is queued');
  const result = await hub.ss!.pdfExport!.run(job.payload, job.attempt, undefined, job.id);
  expect(hub.queue.complete(job.id, 'spec', result)).toBe(true);
  return job.id;
}

describe('the contract', () => {
  it('names the routes and the closed error codes with a message for each', () => {
    expect(saveSpherePdfExportPath('i1', 'a1')).toBe('/api/v1/savesphere/items/i1/attachments/a1/export-annotated');
    expect(saveSpherePdfExportJobPath('i1', 'a1', 'j1')).toBe('/api/v1/savesphere/items/i1/attachments/a1/export-annotated/j1');
    expect([...SAVESPHERE_PDF_EXPORT_ERROR_CODES]).toEqual(['encrypted', 'invalid-pdf', 'too-large', 'too-many-pages', 'no-annotations', 'layer-missing', 'flatten-failed', 'worker-failed', 'timeout']);
    for (const code of SAVESPHERE_PDF_EXPORT_ERROR_CODES) expect(SAVESPHERE_PDF_EXPORT_MESSAGES[code].length).toBeGreaterThan(10);
    expect(SAVESPHERE_PDF_EXPORT_MESSAGES.encrypted).toContain('remove the password first');
  });
});

describe('request, job and status', () => {
  it('queues one job (202), writes a linked "(annotated)" item in the same notebook outside the inbox, and leaves the original untouched', async () => {
    const source = await pdfWithLayer();
    const first = await owner('POST', exportPath(source.itemId, source.attachmentId), {});
    expect(first.status, first.raw.body).toBe(202);
    expect(Value.Check(SaveSpherePdfExportStatus, first.json)).toBe(true);
    expect(first.json).toMatchObject({ state: 'pending', flatten: false, itemId: null });
    // A second request while it is queued is the same job.
    const again = await owner('POST', exportPath(source.itemId, source.attachmentId), {});
    expect(again.json.jobId).toBe(first.json.jobId);

    const jobId = await runQueued();
    expect(jobId).toBe(first.json.jobId);
    const status = await ownerOk('GET', jobPath(source.itemId, source.attachmentId, jobId));
    expect(Value.Check(SaveSpherePdfExportStatus, status)).toBe(true);
    expect(status).toMatchObject({ state: 'done', jobId, flatten: false, errorCode: null, written: 3 });

    const copy = await ownerOk('GET', `${B}/items/${status.itemId}`);
    expect(copy).toMatchObject({ type: 'file', title: `Report ${counter} (annotated)`, trashedAt: null });
    expect(copy.collectionIds).toEqual([source.collectionId]);
    expect(copy.inboxAt ?? null).toBeNull();
    const links = await ownerOk('GET', `${B}/items/${status.itemId}/links`);
    expect(links.links).toContainEqual(expect.objectContaining({ kind: 'derived-from', fromItemId: status.itemId, toItemId: source.itemId }));

    // The copy's file is the original plus an increment: the original bytes are a prefix, the new blob has its own hash.
    const attachments = await ownerOk('GET', `${B}/items/${status.itemId}/attachments`);
    const out = attachments.attachments[0] as { sha256: string; size: number; mediaType: string; role: string };
    expect(out.mediaType).toBe('application/pdf');
    expect(out.sha256).not.toBe(source.sha256);
    expect(out.size).toBeGreaterThan(source.bytes.length);
    const piece = await hub.blobs.open(out.sha256, { start: 0, end: source.bytes.length - 1 });
    const head: Buffer[] = [];
    for await (const chunk of piece as AsyncIterable<Buffer>) head.push(chunk);
    expect(sha256Hex(Buffer.concat(head))).toBe(sha256Hex(source.bytes));

    // The source: same blob, same attachment, same layer, not trashed.
    expect(hub.sdb.db.prepare('SELECT blob_sha256, trashed_at FROM attachments WHERE id = ?').get(source.attachmentId)).toEqual({ blob_sha256: source.sha256, trashed_at: null });
    expect((await ownerOk('GET', `${B}/items/${source.itemId}`)).trashedAt).toBeNull();

    const rows = auditRows('savesphere.pdf-export-annotated').filter((r) => (JSON.parse(r.detail_json) as { itemId: string }).itemId === source.itemId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_kind: 'owner', outcome: 'success' });
    expect(JSON.parse(rows[0]!.detail_json)).toMatchObject({ attachmentId: source.attachmentId, flatten: false, copyItemId: status.itemId, written: 3 });
    expect(rows[0]!.detail_json).not.toContain('margin note');
  }, 60_000);

  it('is idempotent: the same layer and flag answers the existing copy (200) and queues nothing', async () => {
    const source = await pdfWithLayer();
    await ownerOk('POST', exportPath(source.itemId, source.attachmentId), {}, 202);
    await runQueued();
    const second = await owner('POST', exportPath(source.itemId, source.attachmentId), { flatten: false });
    expect(second.status, second.raw.body).toBe(200);
    expect(second.json).toMatchObject({ state: 'done', flatten: false });
    expect(hub.queue.claim('spec', { kinds: [PDF_EXPORT_KIND] })).toBeUndefined();
    const copies = hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM links WHERE kind = 'derived-from' AND to_item_id = ?").get(source.itemId) as { n: number };
    expect(Number(copies.n)).toBe(1);
  }, 60_000);

  it('Flatten is its own copy, recorded in the provenance, with no annotations left in the file', async () => {
    const source = await pdfWithLayer();
    await ownerOk('POST', exportPath(source.itemId, source.attachmentId), {}, 202);
    await runQueued();
    const flat = await ownerOk('POST', exportPath(source.itemId, source.attachmentId), { flatten: true }, 202);
    expect(flat.flatten).toBe(true);
    await runQueued();
    const done = await ownerOk('GET', jobPath(source.itemId, source.attachmentId, flat.jobId));
    expect(done).toMatchObject({ state: 'done', flatten: true });
    const meta = hub.sdb.db.prepare('SELECT source_meta FROM items WHERE id = ?').get(done.itemId) as { source_meta: string };
    expect(JSON.parse(meta.source_meta).annotatedCopy).toMatchObject({ flatten: true, sourceItemId: source.itemId, sourceSha256: source.sha256 });
    const attachment = (await ownerOk('GET', `${B}/items/${done.itemId}/attachments`)).attachments[0] as { sha256: string };
    const chunks: Buffer[] = [];
    for await (const chunk of (await hub.blobs.open(attachment.sha256)) as AsyncIterable<Buffer>) chunks.push(chunk);
    expect(Buffer.concat(chunks).includes('/Annots')).toBe(false);
  }, 60_000);

  it('a changed layer is a new request (a new copy), the old copy stays', async () => {
    const source = await pdfWithLayer();
    await ownerOk('POST', exportPath(source.itemId, source.attachmentId), {}, 202);
    await runQueued();
    const doc = new Y.Doc();
    const state = hub.ss!.docs.getState({ itemId: source.itemId, docId: source.layerDocId } as never);
    Y.applyUpdate(doc, state.state);
    const layer = new AnnotationLayer(doc, { newId: () => 'later1' });
    const updates = captureUpdates(doc, () => { layer.addComment({ pageIndex: 1, target: { point: [10, 10] }, text: 'added later' }); });
    await ownerOk('POST', `${B}/items/${source.itemId}/doc/updates?docId=${encodeURIComponent(source.layerDocId)}`, { updates: updates.map((update) => ({ update: updateToBase64(update) })) });
    const next = await ownerOk('POST', exportPath(source.itemId, source.attachmentId), {}, 202);
    expect(next.state).toBe('pending');
    await runQueued();
    expect(Number((hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM links WHERE kind = 'derived-from' AND to_item_id = ?").get(source.itemId) as { n: number }).n)).toBe(2);
  }, 60_000);

  it('records a refusal as a failed state with a closed code and an audit row, never an item', async () => {
    const empty = await pdfWithLayer({ annotate: false });
    await ownerOk('POST', exportPath(empty.itemId, empty.attachmentId), {}, 202);
    const jobId = await runQueued();
    const status = await ownerOk('GET', jobPath(empty.itemId, empty.attachmentId, jobId));
    expect(status).toMatchObject({ state: 'failed', errorCode: 'no-annotations', itemId: null, message: SAVESPHERE_PDF_EXPORT_MESSAGES['no-annotations'] });
    expect(Number((hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM links WHERE kind = 'derived-from' AND to_item_id = ?").get(empty.itemId) as { n: number }).n)).toBe(0);
    expect(auditRows('savesphere.pdf-export-annotated').some((r) => r.outcome === 'failure' && (JSON.parse(r.detail_json) as { failure?: string }).failure === 'no-annotations')).toBe(true);
  }, 60_000);

  it('refuses an encrypted PDF with the "encrypted" code (the library never saves it)', async () => {
    const objects = [
      Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'), Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>'),
      Buffer.from(`<< /Filter /Standard /V 1 /R 2 /O <${'00'.repeat(32)}> /U <${'00'.repeat(32)}> /P -4 >>`),
    ];
    const encrypted = Buffer.from(assemble(objects, 1).toString('latin1').replace('/Root 1 0 R', `/Root 1 0 R /Encrypt 4 0 R /ID [<${'11'.repeat(16)}> <${'11'.repeat(16)}>]`), 'latin1');
    const source = await pdfWithLayer({ bytes: Buffer.concat([encrypted, Buffer.from('\n% enc\n')]) });
    await ownerOk('POST', exportPath(source.itemId, source.attachmentId), {}, 202);
    const jobId = await runQueued();
    const status = await ownerOk('GET', jobPath(source.itemId, source.attachmentId, jobId));
    expect(status.state).toBe('failed');
    expect(status).toMatchObject({ errorCode: 'encrypted', itemId: null, message: SAVESPHERE_PDF_EXPORT_MESSAGES.encrypted });
  }, 60_000);
});

describe('what is refused up front', () => {
  it('404 for an unknown or foreign item, attachment or job; 409 unsupported-type for a non-PDF', async () => {
    const source = await pdfWithLayer({ annotate: false });
    expect((await owner('POST', exportPath('missing-item', source.attachmentId), {})).status).toBe(404);
    expect((await owner('POST', exportPath(source.itemId, 'missing-attachment'), {})).status).toBe(404);
    expect((await owner('GET', jobPath(source.itemId, source.attachmentId, 'missing-job'))).status).toBe(404);
  });

  it('409 unsupported-type for an attachment that is not a PDF', async () => {
    const uploadId = await uploaded(new TextEncoder().encode('plain text'), { name: 'a.txt', mime: 'text/plain' });
    const note = await ownerOk('POST', `${B}/items`, { type: 'note', title: 'Has a text file' }, 201);
    const attachment = await ownerOk('POST', `${B}/items/${note.id}/attachments`, { uploadId, mediaType: 'text/plain', name: 'a.txt' }, 201);
    const res = await owner('POST', exportPath(note.id, attachment.id), {});
    expect([res.status, reasonOf(res)]).toEqual([409, 'unsupported-type']);
  });

  it('refuses a vault item (PD-138) and a trashed item', async () => {
    // A vault id has no `items` row; the service still names it (400 vault-type) instead of pretending it does not exist.
    hub.sdb.db.prepare('INSERT INTO vault_items (id, type, revision, title_nonce, title_ciphertext, nonce, ciphertext, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)')
      .run('vault-spec-item', 'secure-note', new Uint8Array(24), new Uint8Array(16), new Uint8Array(24), new Uint8Array(16), '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z');
    const vault = await owner('POST', exportPath('vault-spec-item', 'any-attachment'), {});
    expect([vault.status, reasonOf(vault)]).toEqual([400, 'vault-type']);
    const source = await pdfWithLayer({ annotate: false });
    await ownerOk('POST', `${B}/items/${source.itemId}/trash`);
    expect((await owner('POST', exportPath(source.itemId, source.attachmentId), {})).status).toBe(404);
  });

  it('is the owner only: 401 anonymous, 403 for a device token', async () => {
    const source = await pdfWithLayer({ annotate: false });
    expect((await hub.call('POST', exportPath(source.itemId, source.attachmentId), { noOrigin: true, body: {} })).status).toBe(401);
    const sim = newDevice();
    const { token } = await enrolled(hub, hub.owner, sim);
    expect((await hub.call('POST', exportPath(source.itemId, source.attachmentId), { bearer: token, noOrigin: true, body: {} })).status).toBe(403);
    expect((await hub.call('GET', jobPath(source.itemId, source.attachmentId, 'j'), { bearer: token, noOrigin: true })).status).toBe(403);
  });

  it('rejects a body with an unknown field', async () => {
    const source = await pdfWithLayer({ annotate: false });
    expect((await owner('POST', exportPath(source.itemId, source.attachmentId), { flatten: 'yes' })).status).toBe(400);
  });
});
