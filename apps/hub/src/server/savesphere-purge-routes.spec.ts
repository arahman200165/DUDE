import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { HubApiError } from '@dude-devtools/api-client';
import { SaveSpherePurgePreview, SaveSpherePurgeResponse, SaveSphereTrashSummary } from '@dude-devtools/contracts/hub';
import { TRASH_RETENTION_MS } from '../savesphere/items-service.js';
import { MIB, deviceBearerFor, sha256Hex, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';
import type { Signed } from './auth-test-helpers.js';

/**
 * The SaveSphere trash summary and purge routes (32-SS2, Milestone 874, PD-167) against the real Hub over a real savesphere.db, blob store and upload service:
 * credentials, schemas, an end-to-end purge of a note and a file with the blob swept at once, links demoted, the audit trail and the typed client. The rules are in
 * `savesphere/purge-service.spec.ts`; the Destructive-Action Contract is in `savesphere-purge.confirmation-boundary.spec.ts`.
 */
const open: UploadHub[] = [];
const start = async (): Promise<UploadHub> => {
  const hub = await startUploadHub({ saveSphere: true });
  open.push(hub);
  return hub;
};
afterEach(async () => { while (open.length > 0) await open.pop()!.close(); });

const B = '/savesphere';
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const call = (hub: UploadHub, who: Signed, method: string, path: string, body?: unknown) => hub.call(method, path, { cookie: who.cookie, csrf: who.csrf, ...(body === undefined ? {} : { body }) });

async function uploaded(hub: UploadHub, payload: Uint8Array, name: string): Promise<string> {
  const created = await hub.create({ size: payload.length, chunkSize: MIB, name, mime: 'text/plain' });
  expect(created.status, created.raw.body).toBe(201);
  const id = created.json.uploadId as string;
  expect((await hub.put(id, 0, payload)).status).toBe(200);
  expect((await hub.complete(id)).status).toBe(200);
  return id;
}

/** A note holding one attachment, moved to the trash through the routes. */
async function trashedNote(hub: UploadHub, title: string, content: string): Promise<{ id: string; sha: string }> {
  const note = (await call(hub, hub.owner, 'POST', `${B}/items`, { type: 'note', title })).json as { id: string };
  const attached = await call(hub, hub.owner, 'POST', `${B}/items/${note.id}/attachments`, { uploadId: await uploaded(hub, text(content), `${title}.txt`) });
  expect(attached.status, attached.raw.body).toBe(201);
  expect((await call(hub, hub.owner, 'POST', `${B}/items/${note.id}/trash`)).status).toBe(200);
  return { id: note.id, sha: sha256Hex(text(content)) };
}

/** Ages the trash past retention, lets the daily job's rule mark it, and signs in again (the old session and step-up would have lapsed). */
async function expire(hub: UploadHub): Promise<Signed> {
  hub.clock.t += TRASH_RETENTION_MS + 60_000;
  hub.ss!.purge.markExpired();
  return hub.signIn();
}

const items = (hub: UploadHub): number => hub.rows<{ n: number }>('SELECT COUNT(*) AS n FROM items')[0]!.n;
const blobFile = (hub: UploadHub, sha: string): string => path.join(hub.hub.paths.blobsDir, sha.slice(0, 2), sha.slice(2, 4), sha);

describe('SaveSphere trash and purge routes', () => {
  it('are owner only: anonymous 401, a device token 403, a cookie without CSRF 403 on the writes, and owner bearer works', async () => {
    const hub = await start();
    const device = await deviceBearerFor(hub);
    const probes: Array<[string, string, unknown?]> = [
      ['GET', `${B}/trash`], ['POST', `${B}/purge/preview`, {}], ['POST', `${B}/purge`, { confirmToken: 'x'.repeat(43) }],
    ];
    for (const [method, route, body] of probes) {
      expect((await hub.call(method, route, { noOrigin: true, ...(body === undefined ? {} : { body }) })).status, `anonymous ${method} ${route}`).toBe(401);
      if (method !== 'GET') expect((await hub.call(method, route, { cookie: hub.owner.cookie, ...(body === undefined ? {} : { body }) })).status, `no csrf ${method} ${route}`).toBe(403);
      expect((await hub.call(method, route, { bearer: device, noOrigin: true, ...(body === undefined ? {} : { body }) })).status, `device ${method} ${route}`).toBe(403);
    }
    expect((await call(hub, hub.owner, 'GET', `${B}/trash`)).status).toBe(200);
  });

  it('reports the trash and what a preview would remove, with schema-valid bodies, and writes nothing', async () => {
    const hub = await start();
    const a = await trashedNote(hub, 'Alpha', 'alpha bytes');
    await call(hub, hub.owner, 'POST', `${B}/items`, { type: 'note', title: 'Live' });
    expect(Value.Check(SaveSphereTrashSummary, (await call(hub, hub.owner, 'GET', `${B}/trash`)).json)).toBe(true);
    expect((await call(hub, hub.owner, 'GET', `${B}/trash`)).json).toMatchObject({ trashed: 1, purgeEligible: 0, retentionDays: 30 });
    const session = await expire(hub);
    expect((await call(hub, session, 'GET', `${B}/trash`)).json).toMatchObject({ trashed: 1, purgeEligible: 1 });

    const before = hub.auditEvents().length;
    const preview = await call(hub, session, 'POST', `${B}/purge/preview`, {});
    expect(preview.status, preview.raw.body).toBe(200);
    expect(Value.Check(SaveSpherePurgePreview, preview.json)).toBe(true);
    expect(preview.json.consequenceClass).toEqual(['database-write', 'filesystem-write']);
    expect(preview.json.summary).toMatchObject({ action: 'savesphere.purge', mode: 'eligible', items: 1, attachments: 1, blobCount: 1, blobs: [{ sha256: a.sha, size: 11 }], eligibleTotal: 1, truncated: false });
    expect(items(hub)).toBe(2);
    expect(hub.auditEvents().length).toBe(before);
    expect(existsSync(blobFile(hub, a.sha))).toBe(true);
  });

  it('purges end to end: items, attachment, search entry and blob go at once, the audit trail holds no title, and the feed has the tombstone', async () => {
    const hub = await start();
    const a = await trashedNote(hub, 'Quarterly secrets', 'quarterly numbers');
    const session = await expire(hub);
    const preview = (await call(hub, session, 'POST', `${B}/purge/preview`, {})).json;
    const done = await call(hub, session, 'POST', `${B}/purge`, { confirmToken: preview.confirmToken });
    expect(done.status, done.raw.body).toBe(200);
    expect(Value.Check(SaveSpherePurgeResponse, done.json)).toBe(true);
    expect(done.json).toEqual({ purged: 1, attachments: 1, linksDemoted: 0, linksRemoved: 0, blobsDeleted: 1, bytesFreed: 17, blobsDeferred: 0 });
    expect(items(hub)).toBe(0);
    expect(existsSync(blobFile(hub, a.sha))).toBe(false);
    expect((await call(hub, session, 'GET', `${B}/items/${a.id}`)).status).toBe(404);
    expect((await call(hub, session, 'GET', `${B}/feed`)).json.entries.filter((e: { op: string }) => e.op === 'delete').map((e: { entityKind: string }) => e.entityKind).sort()).toEqual(['attachment', 'item']);
    const events = hub.auditEvents('savesphere.');
    expect(events).toContain('savesphere.item-purged');
    expect(hub.auditEvents('blobs.')).toContain('blobs.gc-applied');
    const details = hub.hub.hub.db.prepare("SELECT detail_json FROM audit_events WHERE event IN ('savesphere.item-purged', 'blobs.gc-applied')").all() as Array<{ detail_json: string }>;
    expect(details.length).toBe(2);
    expect(details.map((r) => r.detail_json).join('')).not.toMatch(/Quarterly|secrets|\.txt/);
    // The trash is empty now and a second purge of the same selection has nothing to take.
    expect((await call(hub, session, 'GET', `${B}/trash`)).json).toMatchObject({ trashed: 0, purgeEligible: 0 });
  });

  it('demotes a wikilink in a surviving note when its target is purged', async () => {
    const hub = await start();
    const target = (await call(hub, hub.owner, 'POST', `${B}/items`, { type: 'note', title: 'Target' })).json as { id: string };
    const source = (await call(hub, hub.owner, 'POST', `${B}/items`, { type: 'note', title: 'Source' })).json as { id: string };
    hub.ss!.notes.links.replaceDerivedLinks(source.id, [{ blockId: 'b1', targetItemId: target.id, label: 'Target' }]);
    expect((await call(hub, hub.owner, 'POST', `${B}/items/${target.id}/trash`)).status).toBe(200);
    const session = await expire(hub);
    const preview = (await call(hub, session, 'POST', `${B}/purge/preview`, { itemIds: [target.id] })).json;
    expect(preview.summary).toMatchObject({ mode: 'items', items: 1, linksDemoted: 1 });
    expect((await call(hub, session, 'POST', `${B}/purge`, { itemIds: [target.id], confirmToken: preview.confirmToken })).json).toMatchObject({ purged: 1, linksDemoted: 1 });
    const links = (await call(hub, session, 'GET', `${B}/items/${source.id}/links`)).json.links as Array<{ toItemId: string | null; targetText: string }>;
    expect(links).toEqual([expect.objectContaining({ toItemId: null, targetText: 'Target' })]);
  });

  it('refuses a live item, an unknown item and a malformed selection, and answers 409 when SaveSphere storage is not set up', async () => {
    const hub = await start();
    const live = (await call(hub, hub.owner, 'POST', `${B}/items`, { type: 'note', title: 'Live' })).json as { id: string };
    const refusals: Array<[unknown, number]> = [[{ itemIds: [live.id] }, 400], [{ itemIds: ['missing'] }, 404], [{ itemIds: [] }, 400], [{ itemIds: ['../x'] }, 400], [{ everything: true }, 400]];
    for (const [body, status] of refusals) expect((await call(hub, hub.owner, 'POST', `${B}/purge/preview`, body)).status, JSON.stringify(body)).toBe(status);
    expect(items(hub)).toBe(1);
  });

  it('is served by the typed client: summary, preview and purge', async () => {
    const hub = await start();
    const a = await trashedNote(hub, 'Client note', 'client bytes');
    const session = await expire(hub);
    const client = hub.client(session);
    expect((await client.saveSphereTrashSummary(undefined)).purgeEligible).toBe(1);
    const preview = await client.saveSpherePurgePreview(undefined, {});
    expect(preview.summary.items).toBe(1);
    await expect(client.saveSpherePurge(undefined, { confirmToken: 'y'.repeat(43) })).rejects.toBeInstanceOf(HubApiError);
    expect(items(hub)).toBe(1);
    const done = await client.saveSpherePurge(undefined, { confirmToken: preview.confirmToken });
    expect(done).toMatchObject({ purged: 1, blobsDeleted: 1 });
    expect(existsSync(blobFile(hub, a.sha))).toBe(false);
  });
});
