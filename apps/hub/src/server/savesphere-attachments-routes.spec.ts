import { randomBytes } from 'node:crypto';
import https from 'node:https';
import { afterEach, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { createHubClient, HubApiError } from '@dude-devtools/api-client';
import type { HubRequest, HubResponse, HubTransport } from '@dude-devtools/api-client';
import {
  HUB_API_PREFIX, SAVESPHERE_BLOB_MAX_CONCURRENT_STREAMS, SaveSphereAttachment, SaveSphereAttachmentsResponse, SaveSphereFeedResponse, SaveSphereItem, saveSphereBlobPath,
} from '@dude-devtools/contracts/hub';
import type { UploadSession } from '@dude-devtools/contracts/hub';
import { MIB, deviceBearerFor, sha256Hex, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * The SaveSphere attachment routes and the blob download (32-SS2, Milestone 868, PD-156, PD-158, PD-167) against the real Hub over a real savesphere.db, blob
 * store and upload service: the owner credentials, a file created from a completed upload, a note's attachments and their soft remove, and `GET /blobs/:sha`
 * (whole, ranges, validators, the serving policy, failures and the stream limit). The service rules are specced in `savesphere/attachments-service.spec.ts`.
 */
const open: UploadHub[] = [];
const start = async (): Promise<UploadHub> => {
  const hub = await startUploadHub({ saveSphere: true });
  open.push(hub);
  return hub;
};
afterEach(async () => {
  while (open.length > 0) await open.pop()!.close();
});

const B = '/savesphere';
const BLOBS = `${HUB_API_PREFIX}/savesphere/blobs`;
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

async function uploaded(hub: UploadHub, payload: Uint8Array, meta: { name?: string; mime?: string } = {}): Promise<string> {
  const created = await hub.create({ size: payload.length, chunkSize: MIB, ...meta });
  expect(created.status, created.raw.body).toBe(201);
  const id = (created.json as UploadSession).uploadId;
  for (let i = 0; i < Math.ceil(payload.length / MIB); i += 1) {
    const res = await hub.put(id, i, payload.subarray(i * MIB, (i + 1) * MIB));
    expect(res.status, res.body).toBe(200);
  }
  const done = await hub.complete(id);
  expect(done.status, done.raw.body).toBe(200);
  return id;
}

const call = (hub: UploadHub, method: string, path: string, body?: unknown) =>
  hub.call(method, path, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) });
const reasonOf = (res: { json: unknown }): unknown => (res.json as { error?: { reason?: string } }).error?.reason;
const note = async (hub: UploadHub, title = 'Note'): Promise<{ id: string }> => (await call(hub, 'POST', `${B}/items`, { type: 'note', title })).json as { id: string };
const attach = async (hub: UploadHub, itemId: string, payload: Uint8Array, meta: { name?: string; mime?: string } = {}, extra: Record<string, unknown> = {}) => {
  const uploadId = await uploaded(hub, payload, meta);
  return call(hub, 'POST', `${B}/items/${itemId}/attachments`, { uploadId, ...extra });
};

interface Raw { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }

/** A GET with the owner cookie, returning the raw bytes and headers (the shared helpers parse JSON). */
function getRaw(hub: UploadHub, path: string, headers: Record<string, string> = {}, who: 'cookie' | { bearer: string } | null = 'cookie'): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const base: Record<string, string> = { origin: `https://localhost:${hub.hub.port}`, host: `localhost:${hub.hub.port}`, ...headers };
    if (who === 'cookie') base.cookie = `__Host-dude_session=${hub.owner.cookie}`;
    else if (who !== null) base.authorization = `Bearer ${who.bearer}`;
    const req = https.request({ host: '127.0.0.1', port: hub.hub.port, path, method: 'GET', ca: hub.hub.tls.certPem, headers: base, servername: 'localhost' }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** A transport that can return bytes (`responseType: 'bytes'`), as the typed client's blob method needs. */
function bytesTransport(hub: UploadHub): HubTransport {
  return {
    request: (req: HubRequest): Promise<HubResponse> => new Promise((resolve, reject) => {
      const headers: Record<string, string> = { origin: `https://localhost:${hub.hub.port}`, host: `localhost:${hub.hub.port}`, cookie: `__Host-dude_session=${hub.owner.cookie}`, ...req.headers };
      if (req.method !== 'GET') headers['x-dude-csrf'] = hub.owner.csrf;
      const payload = req.body === undefined ? undefined : Buffer.from(JSON.stringify(req.body));
      if (payload !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = String(payload.length); }
      const r = https.request({ host: '127.0.0.1', port: hub.hub.port, path: req.path, method: req.method, ca: hub.hub.tls.certPem, headers, servername: 'localhost' }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          const body = Buffer.concat(parts);
          const flat: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') flat[k] = v;
          const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
          resolve({
            status: res.statusCode ?? 0, headers: flat,
            body: req.responseType === 'bytes' && ok ? new Uint8Array(body) : body.length === 0 ? undefined : (JSON.parse(body.toString('utf8')) as unknown),
          });
        });
      });
      r.on('error', reject);
      r.end(payload);
    }),
  };
}

describe('attachment routes: credentials', () => {
  it('refuses an anonymous caller, a cookie without CSRF and a device token on every attachment route and on the blob download', async () => {
    const hub = await start();
    const item = await note(hub);
    const added = await attach(hub, item.id, text('guarded'), { name: 'g.txt', mime: 'text/plain' });
    expect(added.status).toBe(201);
    const attachment = added.json as { id: string; sha256: string };
    const device = await deviceBearerFor(hub);
    const probes: Array<[string, string, unknown?]> = [
      ['POST', `${B}/items/${item.id}/attachments`, { uploadId: 'x' }],
      ['GET', `${B}/items/${item.id}/attachments`],
      ['POST', `${B}/items/${item.id}/attachments/${attachment.id}/trash`],
      ['POST', `${B}/items/${item.id}/attachments/${attachment.id}/restore`],
      ['GET', `${B}/blobs/${attachment.sha256}`],
    ];
    for (const [method, path, body] of probes) {
      const anonymous = await hub.call(method, path, { noOrigin: true, ...(body === undefined ? {} : { body }) });
      expect(anonymous.status, `anonymous ${method} ${path}`).toBe(401);
      if (method !== 'GET') {
        const noCsrf = await hub.call(method, path, { cookie: hub.owner.cookie, ...(body === undefined ? {} : { body }) });
        expect(noCsrf.status, `no csrf ${method} ${path}`).toBe(403);
      }
      const asDevice = await hub.call(method, path, { bearer: device, noOrigin: true, ...(body === undefined ? {} : { body }) });
      expect(asDevice.status, `device ${method} ${path}`).toBe(403);
    }
    expect((await call(hub, 'GET', `${B}/items/${item.id}/attachments`)).json).toMatchObject({ attachments: [{ id: attachment.id, trashedAt: null }] });
  });

  it('serves the blob to the owner bearer as well as the cookie', async () => {
    const hub = await start();
    const item = await note(hub);
    const attachment = (await attach(hub, item.id, text('by bearer'), { name: 'b.txt' })).json as { sha256: string };
    const bearer = (await hub.call('POST', '/auth/owner/bearer', { bearer: await deviceBearerFor(hub), body: { password: 'a very long password' } })).json.accessToken as string;
    const viaBearer = await getRaw(hub, `${BLOBS}/${attachment.sha256}`, {}, { bearer });
    expect([viaBearer.status, viaBearer.body.toString()]).toEqual([200, 'by bearer']);
    expect((await getRaw(hub, `${BLOBS}/${attachment.sha256}`, {}, null)).status).toBe(401);
  });
});

describe('attachment routes: files and attachments', () => {
  it('creates a File item and its file in one request, and lists it as the item\'s original', async () => {
    const hub = await start();
    const payload = randomBytes(2 * MIB + 17);
    const uploadId = await uploaded(hub, payload, { name: 'scan.bin', mime: 'application/zip' });
    const created = await call(hub, 'POST', `${B}/items`, { type: 'file', file: { uploadId }, tags: ['Inbox'] });
    expect(created.status, created.raw.body).toBe(201);
    expect(Value.Check(SaveSphereItem, created.json)).toBe(true);
    const item = created.json as { id: string };
    expect(created.json).toMatchObject({ type: 'file', title: 'scan.bin', tags: ['inbox'], revision: 1 });

    const listed = await call(hub, 'GET', `${B}/items/${item.id}/attachments`);
    expect(listed.status).toBe(200);
    expect(Value.Check(SaveSphereAttachmentsResponse, listed.json)).toBe(true);
    expect((listed.json as { attachments: unknown[] }).attachments).toEqual([
      expect.objectContaining({ itemId: item.id, name: 'scan.bin', mediaType: 'application/zip', size: payload.length, sha256: sha256Hex(payload), role: 'original', trashedAt: null, revision: 1 }),
    ]);
    expect(hub.auditEvents('savesphere.')).toEqual(expect.arrayContaining(['savesphere.item-created', 'savesphere.attachment-added']));
    const details = hub.hub.hub.db.prepare("SELECT detail_json FROM audit_events WHERE event LIKE 'savesphere.attachment%'").all() as Array<{ detail_json: string }>;
    for (const row of details) expect(row.detail_json).not.toContain('scan.bin');

    // The same request with the title given keeps it, and a file on a note, an unfinished upload and someone else's upload are refused with a reason.
    const titled = await call(hub, 'POST', `${B}/items`, { type: 'file', title: 'Mine', file: { uploadId: await uploaded(hub, text('another'), { name: 'a.bin' }) } });
    expect(titled.json).toMatchObject({ title: 'Mine' });
    const onNote = await call(hub, 'POST', `${B}/items`, { type: 'note', file: { uploadId: await uploaded(hub, text('x'), { name: 'x.bin' }) } });
    expect([onNote.status, reasonOf(onNote)]).toEqual([400, 'invalid']);
    const open = (await hub.create({ size: 10, chunkSize: MIB, name: 'open.bin' })).json as UploadSession;
    const unfinished = await call(hub, 'POST', `${B}/items`, { type: 'file', file: { uploadId: open.uploadId } });
    expect([unfinished.status, reasonOf(unfinished)]).toEqual([409, 'upload-not-complete']);
    const ghost = await call(hub, 'POST', `${B}/items`, { type: 'file', file: { uploadId: 'does-not-exist' } });
    expect([ghost.status, reasonOf(ghost)]).toEqual([404, 'not-found']);
    expect((await call(hub, 'POST', `${B}/items`, { type: 'file', file: { uploadId: open.uploadId, extra: 1 } })).status).toBe(400);
    const files = hub.rows<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE type = 'file'");
    expect(files).toEqual([{ n: 2 }]); // the refusals left no file item behind
  }, 60_000);

  it('adds, lists, trashes and restores a note\'s attachments, with the rules of role and state', async () => {
    const hub = await start();
    const item = await note(hub);
    const added = await attach(hub, item.id, text('first'), { name: 'one.txt', mime: 'text/plain' });
    expect(added.status).toBe(201);
    expect(Value.Check(SaveSphereAttachment, added.json)).toBe(true);
    const one = added.json as { id: string; role: string };
    expect(one.role).toBe('attachment');
    const two = (await attach(hub, item.id, text('second'), { name: 'two.txt' }, { name: 'Renamed.txt', mediaType: 'TEXT/Markdown; charset=utf-8' })).json as { id: string };
    expect((await call(hub, 'GET', `${B}/items/${item.id}/attachments`)).json).toMatchObject({ attachments: [{ id: one.id }, { id: two.id, name: 'Renamed.txt', mediaType: 'text/markdown' }] });

    const refusedRole = await attach(hub, item.id, text('third'), { name: 'three.txt' }, { role: 'original' });
    expect([refusedRole.status, reasonOf(refusedRole)]).toEqual([400, 'invalid']);

    const trashed = await call(hub, 'POST', `${B}/items/${item.id}/attachments/${one.id}/trash`);
    expect([trashed.status, trashed.json]).toEqual([200, expect.objectContaining({ id: one.id, revision: 2, trashedAt: expect.any(String) })]);
    expect((await call(hub, 'GET', `${B}/items/${item.id}/attachments`)).json).toMatchObject({ attachments: [{ id: two.id }] });
    expect((await call(hub, 'GET', `${B}/items/${item.id}/attachments?trashed=true`)).json).toMatchObject({ attachments: [{ id: one.id }] });
    expect(((await call(hub, 'GET', `${B}/items/${item.id}/attachments?trashed=any`)).json as { attachments: unknown[] }).attachments).toHaveLength(2);
    const restored = await call(hub, 'POST', `${B}/items/${item.id}/attachments/${one.id}/restore`);
    expect(restored.json).toMatchObject({ id: one.id, revision: 3, trashedAt: null });
    expect(hub.auditEvents('savesphere.attachment')).toEqual(['savesphere.attachment-added', 'savesphere.attachment-added', 'savesphere.attachment-trashed', 'savesphere.attachment-restored']);

    // Unknown items and attachments, an attachment under the wrong item, and a bad shape.
    expect((await call(hub, 'GET', `${B}/items/nope/attachments`)).status).toBe(404);
    expect((await call(hub, 'POST', `${B}/items/nope/attachments`, { uploadId: 'u' })).status).toBe(404);
    const other = await note(hub, 'Other');
    expect((await call(hub, 'POST', `${B}/items/${other.id}/attachments/${one.id}/trash`)).status).toBe(404);
    expect((await call(hub, 'POST', `${B}/items/${item.id}/attachments/ghost/restore`)).status).toBe(404);
    expect((await call(hub, 'POST', `${B}/items/${item.id}/attachments`, {})).status).toBe(400);
    expect((await call(hub, 'POST', `${B}/items/${item.id}/attachments`, { uploadId: 'u', role: 'cover' })).status).toBe(400);
    expect((await call(hub, 'GET', `${B}/items/${item.id}/attachments?trashed=maybe`)).status).toBe(400);

    // A File item's own file cannot be trashed alone; a trashed item takes no new files.
    const file = (await call(hub, 'POST', `${B}/items`, { type: 'file', file: { uploadId: await uploaded(hub, text('orig'), { name: 'o.bin' }) } })).json as { id: string };
    const original = ((await call(hub, 'GET', `${B}/items/${file.id}/attachments`)).json as { attachments: Array<{ id: string }> }).attachments[0]!;
    expect((await call(hub, 'POST', `${B}/items/${file.id}/attachments/${original.id}/trash`)).status).toBe(400);
    await call(hub, 'POST', `${B}/items/${item.id}/trash`);
    const late = await attach(hub, item.id, text('late'), { name: 'late.txt' });
    expect([late.status, reasonOf(late)]).toEqual([400, 'invalid']);
  }, 60_000);

  it('writes an attachment row to the change feed that the feed contract accepts', async () => {
    const hub = await start();
    const item = await note(hub);
    const added = (await attach(hub, item.id, text('feed'), { name: 'f.txt' })).json as { id: string };
    await call(hub, 'POST', `${B}/items/${item.id}/attachments/${added.id}/trash`);
    const feed = await call(hub, 'GET', `${B}/feed`);
    expect(Value.Check(SaveSphereFeedResponse, feed.json)).toBe(true);
    expect((feed.json as { entries: Array<{ entityKind: string; entityId: string; revision: number }> }).entries.filter((e) => e.entityKind === 'attachment'))
      .toEqual([expect.objectContaining({ entityId: added.id, revision: 1 }), expect.objectContaining({ entityId: added.id, revision: 2 })]);
  });
});

describe('blob download', () => {
  it('serves the whole blob with its validators, then a 304 for a matching If-None-Match', async () => {
    const hub = await start();
    const item = await note(hub);
    const payload = randomBytes(3 * MIB + 5);
    const sha = sha256Hex(payload);
    await attach(hub, item.id, payload, { name: 'Résumé "final".bin', mime: 'application/octet-stream' });

    const res = await getRaw(hub, `${BLOBS}/${sha}`);
    expect(res.status).toBe(200);
    expect(res.body.equals(Buffer.from(payload))).toBe(true);
    expect(res.headers).toMatchObject({
      'content-length': String(payload.length), 'accept-ranges': 'bytes', etag: `"${sha}"`, 'cache-control': 'private, no-cache', 'content-type': 'application/octet-stream',
      'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'cross-origin-resource-policy': 'same-origin',
    });
    const disposition = String(res.headers['content-disposition']);
    expect(disposition).toBe(`attachment; filename="R_sum_ _final_.bin"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%22final%22.bin`);
    expect(disposition).not.toMatch(/[\r\n]/);

    for (const validator of [`"${sha}"`, `W/"${sha}"`, `"other", "${sha}"`, '*']) {
      const cached = await getRaw(hub, `${BLOBS}/${sha}`, { 'if-none-match': validator });
      expect([cached.status, cached.body.length], validator).toEqual([304, 0]);
      expect(cached.headers.etag).toBe(`"${sha}"`);
    }
    expect((await getRaw(hub, `${BLOBS}/${sha}`, { 'if-none-match': '"nope"' })).status).toBe(200);
  }, 60_000);

  it('answers one byte range with 206 and Content-Range, across the read-chunk boundary, and 416 for the rest', async () => {
    const hub = await start();
    const item = await note(hub);
    const payload = randomBytes(2 * MIB + 100);
    const sha = sha256Hex(payload);
    await attach(hub, item.id, payload, { name: 'r.bin' });
    const size = payload.length;
    const slice = (a: number, b: number): Buffer => Buffer.from(payload.subarray(a, b + 1));

    const middle = await getRaw(hub, `${BLOBS}/${sha}`, { range: 'bytes=10-19' });
    expect([middle.status, middle.headers['content-range'], middle.headers['content-length']]).toEqual([206, `bytes 10-19/${size}`, '10']);
    expect(middle.body.equals(slice(10, 19))).toBe(true);
    const across = await getRaw(hub, `${BLOBS}/${sha}`, { range: `bytes=${MIB - 8}-${MIB + 7}` });
    expect([across.status, across.headers['content-range']]).toEqual([206, `bytes ${MIB - 8}-${MIB + 7}/${size}`]);
    expect(across.body.equals(slice(MIB - 8, MIB + 7))).toBe(true);
    const open = await getRaw(hub, `${BLOBS}/${sha}`, { range: `bytes=${size - 30}-` });
    expect([open.status, open.headers['content-range']]).toEqual([206, `bytes ${size - 30}-${size - 1}/${size}`]);
    expect(open.body.equals(slice(size - 30, size - 1))).toBe(true);
    const suffix = await getRaw(hub, `${BLOBS}/${sha}`, { range: 'bytes=-4' });
    expect([suffix.status, suffix.headers['content-range']]).toEqual([206, `bytes ${size - 4}-${size - 1}/${size}`]);
    expect(suffix.body.equals(slice(size - 4, size - 1))).toBe(true);
    const clipped = await getRaw(hub, `${BLOBS}/${sha}`, { range: `bytes=${size - 2}-${size + 1000}` });
    expect([clipped.status, clipped.body.length]).toEqual([206, 2]);

    for (const bad of [`bytes=${size}-`, 'bytes=999999999-', 'bytes=5-2', 'bytes=-0', 'bytes=0-1,3-4', 'items=0-1', 'bytes=-']) {
      const refused = await getRaw(hub, `${BLOBS}/${sha}`, { range: bad });
      expect([refused.status, refused.headers['content-range']], bad).toEqual([416, `bytes */${size}`]);
    }
  }, 60_000);

  it('serves only inert media under its own type and inline on request; everything else is an octet-stream download', async () => {
    const hub = await start();
    const item = await note(hub);
    const cases: Array<{ name: string; mime: string; inlineType: string; inlineDisposition: string; defaultDisposition: string }> = [
      { name: 'p.png', mime: 'image/png', inlineType: 'image/png', inlineDisposition: 'inline', defaultDisposition: 'attachment' },
      { name: 'n.txt', mime: 'text/plain', inlineType: 'text/plain; charset=utf-8', inlineDisposition: 'inline', defaultDisposition: 'attachment' },
      { name: 'v.mp4', mime: 'video/mp4', inlineType: 'video/mp4', inlineDisposition: 'inline', defaultDisposition: 'attachment' },
      { name: 'v.svg', mime: 'image/svg+xml', inlineType: 'image/svg+xml', inlineDisposition: 'attachment', defaultDisposition: 'attachment' },
      { name: 'page.html', mime: 'text/html', inlineType: 'application/octet-stream', inlineDisposition: 'attachment', defaultDisposition: 'attachment' },
      { name: 'doc.pdf', mime: 'application/pdf', inlineType: 'application/octet-stream', inlineDisposition: 'attachment', defaultDisposition: 'attachment' },
      { name: 'app.js', mime: 'application/javascript', inlineType: 'application/octet-stream', inlineDisposition: 'attachment', defaultDisposition: 'attachment' },
    ];
    for (const [index, c] of cases.entries()) {
      const payload = text(`<script>alert(${index})</script>`);
      const added = (await attach(hub, item.id, payload, { name: c.name, mime: c.mime })).json as { sha256: string };
      const plain = await getRaw(hub, `${BLOBS}/${added.sha256}`);
      expect(String(plain.headers['content-disposition']).startsWith(`${c.defaultDisposition};`), `${c.name} default`).toBe(true);
      const inline = await getRaw(hub, `${BLOBS}/${added.sha256}?disposition=inline`);
      expect([inline.headers['content-type'], String(inline.headers['content-disposition']).split(';')[0]], `${c.name} inline`).toEqual([c.inlineType, c.inlineDisposition]);
      expect(inline.headers['x-content-type-options']).toBe('nosniff');
    }
    expect((await getRaw(hub, `${BLOBS}/${sha256Hex(text('x'))}?disposition=sideways`)).status).toBe(400);
  }, 60_000);

  it('serves nothing an attachment does not reference, and answers an honest 409 when the bytes are gone', async () => {
    const hub = await start();
    const item = await note(hub);
    const attachment = (await attach(hub, item.id, text('present'), { name: 'p.txt' })).json as { id: string; sha256: string };

    // A hash nobody attached: unknown, a stored but unattached blob, an upload's blob that was never adopted, and a malformed hash.
    expect((await getRaw(hub, `${BLOBS}/${'c'.repeat(64)}`)).status).toBe(404);
    const stray = await hub.blobs.put(text('stored but never attached'));
    expect((await getRaw(hub, `${BLOBS}/${stray.sha256}`)).status).toBe(404);
    const pending = await uploaded(hub, text('pending upload'), { name: 'pending.bin' });
    expect(pending).toBeTruthy();
    expect((await getRaw(hub, `${BLOBS}/${sha256Hex(text('pending upload'))}`)).status).toBe(404);
    for (const bad of ['short', 'A'.repeat(64), `${'a'.repeat(63)}g`, `${'a'.repeat(64)}0`]) expect((await getRaw(hub, `${BLOBS}/${bad}`)).status, bad).toBe(400);
    const notFound = JSON.parse((await getRaw(hub, `${BLOBS}/${'c'.repeat(64)}`)).body.toString()) as { error: { code: string; reason: string } };
    expect(notFound.error).toMatchObject({ code: 'not-found', reason: 'not-found' });

    // A trashed attachment and a trashed item are still the owner's file.
    await call(hub, 'POST', `${B}/items/${item.id}/attachments/${attachment.id}/trash`);
    expect((await getRaw(hub, `${BLOBS}/${attachment.sha256}`)).status).toBe(200);
    await call(hub, 'POST', `${B}/items/${item.id}/trash`);
    expect((await getRaw(hub, `${BLOBS}/${attachment.sha256}`)).status).toBe(200);

    // The catalogue says it is not intact, or the file is gone from the disk although the catalogue says ok.
    hub.sdb.db.prepare("UPDATE blobs SET state = 'corrupt' WHERE sha256 = ?").run(attachment.sha256);
    const corrupt = await getRaw(hub, `${BLOBS}/${attachment.sha256}`);
    expect([corrupt.status, JSON.parse(corrupt.body.toString()).error.reason]).toEqual([409, 'blob-unavailable']);
    hub.sdb.db.prepare("UPDATE blobs SET state = 'ok' WHERE sha256 = ?").run(attachment.sha256);
    await hub.blobs.delete(attachment.sha256);
    const lost = await getRaw(hub, `${BLOBS}/${attachment.sha256}`);
    expect([lost.status, JSON.parse(lost.body.toString()).error.reason]).toEqual([409, 'blob-unavailable']);
  }, 60_000);

  it(`allows ${SAVESPHERE_BLOB_MAX_CONCURRENT_STREAMS} open downloads per owner, answers 429 beyond that and frees a slot when one closes`, async () => {
    const hub = await start();
    const item = await note(hub);
    const payload = randomBytes(8 * MIB);
    const sha = sha256Hex(payload);
    await attach(hub, item.id, payload, { name: 'big.bin' });

    // Each download is held open: the response head arrives, the body is never read, so backpressure keeps the server stream open.
    const held: Array<{ req: import('node:http').ClientRequest; res: import('node:http').IncomingMessage }> = [];
    const hold = (): Promise<void> => new Promise((resolve, reject) => {
      const req = https.request({
        host: '127.0.0.1', port: hub.hub.port, path: `${BLOBS}/${sha}`, method: 'GET', ca: hub.hub.tls.certPem, servername: 'localhost',
        headers: { origin: `https://localhost:${hub.hub.port}`, host: `localhost:${hub.hub.port}`, cookie: `__Host-dude_session=${hub.owner.cookie}` },
      }, (res) => { res.pause(); held.push({ req, res }); resolve(); });
      req.on('error', reject);
      req.end();
    });
    try {
      for (let i = 0; i < SAVESPHERE_BLOB_MAX_CONCURRENT_STREAMS; i += 1) await hold();
      const over = await getRaw(hub, `${BLOBS}/${sha}`);
      expect([over.status, over.headers['retry-after']]).toEqual([429, '1']);
      expect(JSON.parse(over.body.toString()).error.code).toBe('rate-limited');
      held.pop()!.req.destroy();
      let status = 0;
      for (let i = 0; i < 50 && status !== 200; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        status = (await getRaw(hub, `${BLOBS}/${sha}`, { range: 'bytes=0-9' })).status === 206 ? 200 : 0;
      }
      expect(status).toBe(200);
    } finally {
      for (const { req } of held) req.destroy();
    }
  }, 60_000);
});

describe('attachments through the typed client', () => {
  it('drives the routes end to end, fetches the blob whole and by range, and exposes the reason of a refusal', async () => {
    const hub = await start();
    const client = createHubClient(bytesTransport(hub), { clientProtocol: 3, minHubProtocol: 1 });
    const payload = randomBytes(MIB + 321);
    const sha = sha256Hex(payload);
    const uploadId = await uploaded(hub, payload, { name: 'typed.bin', mime: 'application/zip' });

    const file = await client.saveSphereCreateItem(undefined, { type: 'file', file: { uploadId } });
    expect(file).toMatchObject({ type: 'file', title: 'typed.bin' });
    const listed = await client.saveSphereListAttachments(undefined, file.id);
    expect(listed.attachments).toEqual([expect.objectContaining({ sha256: sha, role: 'original', mediaType: 'application/zip', size: payload.length })]);

    const whole = await client.saveSphereGetBlob(undefined, sha);
    expect([whole.status, whole.size, Buffer.from(whole.bytes).equals(Buffer.from(payload))]).toEqual([200, payload.length, true]);
    const piece = await client.saveSphereGetBlob(undefined, sha, { range: { start: 100, end: 199 } });
    expect([piece.status, piece.start, piece.end, piece.size]).toEqual([206, 100, 199, payload.length]);
    expect(Buffer.from(piece.bytes).equals(Buffer.from(payload.subarray(100, 200)))).toBe(true);
    const tail = await client.saveSphereGetBlob(undefined, sha, { range: { start: payload.length - 5 } });
    expect([tail.status, tail.bytes.length]).toEqual([206, 5]);
    await expect(client.saveSphereGetBlob(undefined, sha, { range: { start: 5, end: 2 } })).rejects.toBeInstanceOf(RangeError);
    expect(await client.saveSphereGetBlob(undefined, 'f'.repeat(64)).catch((e: unknown) => e)).toMatchObject({ status: 404, code: 'not-found', reason: 'not-found' });

    const side = await client.saveSphereCreateItem(undefined, { type: 'note', title: 'Typed note' });
    const sideUpload = await uploaded(hub, text('typed attachment'), { name: 'side.txt', mime: 'text/plain' });
    const attachment = await client.saveSphereAddAttachment(undefined, side.id, { uploadId: sideUpload });
    expect(attachment).toMatchObject({ itemId: side.id, role: 'attachment', name: 'side.txt', revision: 1 });
    const trashed = await client.saveSphereTrashAttachment(undefined, side.id, attachment.id);
    expect(trashed).toMatchObject({ revision: 2 });
    expect((await client.saveSphereListAttachments(undefined, side.id)).attachments).toEqual([]);
    expect((await client.saveSphereListAttachments(undefined, side.id, { trashed: true })).attachments).toHaveLength(1);
    expect(await client.saveSphereRestoreAttachment(undefined, side.id, attachment.id)).toMatchObject({ revision: 3, trashedAt: null });
    const refused = await client.saveSphereAddAttachment(undefined, side.id, { uploadId: 'ghost' }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(HubApiError);
    expect(refused).toMatchObject({ status: 404, reason: 'not-found' });
  }, 60_000);
});
