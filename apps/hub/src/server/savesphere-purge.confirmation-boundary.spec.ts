import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SAVESPHERE_PURGE_ACTION, SAVESPHERE_PURGE_CONSEQUENCE_CLASS } from '@dude-devtools/contracts/hub';
import { createSession, STEP_UP_WINDOW_MS } from '../auth/sessions.js';
import { CONFIRMATION_TTL_MS } from '../security/confirmation-store.js';
import { TRASH_RETENTION_MS } from '../savesphere/items-service.js';
import { enrolled } from './device-test-helpers.js';
import { MIB, sha256Hex, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';
import type { Signed } from './auth-test-helpers.js';

/**
 * Destructive-Action Contract for the SaveSphere permanent purge (Milestone 874, PD-167). Purge is two-step: `purge/preview` changes and audits nothing and issues a
 * single-use, 60-second token bound to the session and to the exact selection (item ids and revisions); `purge` needs step-up and that token. Nothing is deleted by a
 * timer: the daily job only marks. Consequence class: database-write and filesystem-write. Every refusal below leaves the items, attachments, blob references, blob
 * files and the audit log exactly as they were.
 */
const open: UploadHub[] = [];
afterEach(async () => { while (open.length > 0) await open.pop()!.close(); });

const B = '/savesphere';
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

const call = (hub: UploadHub, who: Signed, method: string, route: string, body?: unknown) => hub.call(method, route, { cookie: who.cookie, csrf: who.csrf, ...(body === undefined ? {} : { body }) });
const preview = (hub: UploadHub, who: Signed, body: unknown = {}) => call(hub, who, 'POST', `${B}/purge/preview`, body);
const apply = (hub: UploadHub, who: Signed, confirmToken: string, body: Record<string, unknown> = {}) => call(hub, who, 'POST', `${B}/purge`, { ...body, confirmToken });

async function trashedNote(hub: UploadHub, title: string, content: string, who: Signed = hub.owner): Promise<{ id: string; sha: string }> {
  const note = (await call(hub, who, 'POST', `${B}/items`, { type: 'note', title })).json as { id: string };
  const created = await hub.create({ size: content.length, chunkSize: MIB, name: `${title}.txt`, mime: 'text/plain' }, who);
  const uploadId = created.json.uploadId as string;
  expect((await hub.put(uploadId, 0, text(content), { who })).status).toBe(200);
  expect((await hub.complete(uploadId, who)).status).toBe(200);
  expect((await call(hub, who, 'POST', `${B}/items/${note.id}/attachments`, { uploadId })).status).toBe(201);
  expect((await call(hub, who, 'POST', `${B}/items/${note.id}/trash`)).status).toBe(200);
  return { id: note.id, sha: sha256Hex(text(content)) };
}

/** Two trashed notes with a file each, aged past retention and marked by the job's rule; returns a fresh stepped-up session. */
async function world(): Promise<{ hub: UploadHub; s: Signed; a: { id: string; sha: string }; b: { id: string; sha: string } }> {
  const hub = await startUploadHub({ saveSphere: true });
  open.push(hub);
  const a = await trashedNote(hub, 'Alpha', 'alpha bytes');
  const b = await trashedNote(hub, 'Beta', 'beta bytes!');
  hub.clock.t += TRASH_RETENTION_MS + 60_000;
  hub.ss!.purge.markExpired();
  return { hub, s: await hub.signIn(), a, b };
}

const blobFile = (hub: UploadHub, sha: string): string => path.join(hub.hub.paths.blobsDir, sha.slice(0, 2), sha.slice(2, 4), sha);
const count = (hub: UploadHub, table: string): number => hub.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)[0]!.n;
const auditRows = (hub: UploadHub): number => (hub.hub.hub.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get() as { n: number }).n;
/** Everything a purge could change: the content, its references, the feed, the blob files and the audit log. */
const snapshot = (hub: UploadHub, shas: string[]): string => JSON.stringify([
  count(hub, 'items'), count(hub, 'attachments'), count(hub, 'blob_refs'), count(hub, 'blobs'), count(hub, 'change_feed'), count(hub, 'tombstones'), count(hub, 'audit_outbox'), auditRows(hub),
  shas.map((sha) => existsSync(blobFile(hub, sha))),
]);

describe('SaveSphere purge confirmation boundary', () => {
  it('is tagged database-write and filesystem-write, and the preview changes and audits nothing', async () => {
    const { hub, s, a, b } = await world();
    expect(SAVESPHERE_PURGE_ACTION).toBe('savesphere.purge');
    expect([...SAVESPHERE_PURGE_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write']);
    const before = snapshot(hub, [a.sha, b.sha]);
    const res = await preview(hub, s);
    expect(res.status).toBe(200);
    expect(res.json.consequenceClass).toEqual(['database-write', 'filesystem-write']);
    expect(res.json.confirmToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(res.json.expiresAt)).toBe(hub.clock.t + CONFIRMATION_TTL_MS);
    expect(res.json.summary).toMatchObject({ items: 2, attachments: 2, blobCount: 2 });
    expect(snapshot(hub, [a.sha, b.sha])).toBe(before);
    expect(count(hub, 'items')).toBe(2);
  });

  it('nothing is deleted without a preview: no token, a made-up token and a token for nothing delete nothing', async () => {
    const { hub, s, a, b } = await world();
    const before = snapshot(hub, [a.sha, b.sha]);
    expect((await call(hub, s, 'POST', `${B}/purge`, {})).status).toBe(400);
    expect((await apply(hub, s, 'q'.repeat(43))).status).toBe(403);
    expect((await apply(hub, s, 'q'.repeat(43), { itemIds: [a.id] })).status).toBe(403);
    expect(snapshot(hub, [a.sha, b.sha])).toBe(before);
  });

  it('the timer path only marks: the daily rule leaves every item, attachment and file in place', async () => {
    const { hub, a, b } = await world();
    const before = snapshot(hub, [a.sha, b.sha]);
    hub.clock.t += 400 * 24 * 3600_000;
    expect(hub.ss!.purge.markExpired()).toEqual({ marked: 0 });
    expect(snapshot(hub, [a.sha, b.sha])).toBe(before);
    expect(count(hub, 'items')).toBe(2);
  });

  it('applies only with the token: single use, 60 seconds, and a failed attempt spends it', async () => {
    const { hub, s, a, b } = await world();
    // Expiry.
    const stale = (await preview(hub, s)).json.confirmToken as string;
    const staleSession = s;
    hub.clock.t += CONFIRMATION_TTL_MS + 1;
    const late = await apply(hub, staleSession, stale);
    expect(late.status).toBe(403);
    expect(count(hub, 'items')).toBe(2);
    // The happy path, then replay.
    const good = (await preview(hub, s)).json.confirmToken as string;
    const before = snapshot(hub, [a.sha, b.sha]);
    const done = await apply(hub, s, good);
    expect(done.status, done.raw.body).toBe(200);
    expect(done.json).toMatchObject({ purged: 2, attachments: 2, blobsDeleted: 2 });
    expect(snapshot(hub, [a.sha, b.sha])).not.toBe(before);
    expect(count(hub, 'items')).toBe(0);
    expect((await apply(hub, s, good)).status).toBe(403);
    // A token spent by a refused attempt is gone: the right selection with it is refused too.
    const again = await trashedNote(hub, 'Gamma', 'gamma', s);
    hub.clock.t += TRASH_RETENTION_MS + 60_000;
    hub.ss!.purge.markExpired();
    const fresh = await hub.signIn();
    const token = (await preview(hub, fresh, { itemIds: [again.id] })).json.confirmToken as string;
    expect((await apply(hub, fresh, token, { itemIds: ['someone-else'] })).status).toBe(409);
    expect((await apply(hub, fresh, token, { itemIds: [again.id] })).status).toBe(403);
    expect(count(hub, 'items')).toBe(1);
  });

  it('a token is bound to the exact selection: another selection, the whole eligible set versus a list, and an older state of the trash are all refused', async () => {
    const { hub, s, a, b } = await world();
    const before = snapshot(hub, [a.sha, b.sha]);
    // One item's token cannot purge the other, nor both.
    const tokenA = (await preview(hub, s, { itemIds: [a.id] })).json.confirmToken as string;
    const crossed = await apply(hub, s, tokenA, { itemIds: [b.id] });
    expect([crossed.status, crossed.json.error.code]).toEqual([409, 'conflict']);
    expect(snapshot(hub, [a.sha, b.sha])).toBe(before);
    const tokenA2 = (await preview(hub, s, { itemIds: [a.id] })).json.confirmToken as string;
    expect((await apply(hub, s, tokenA2, { itemIds: [a.id, b.id] })).status).toBe(409);
    // The eligible-set token cannot be spent on an explicit list of the same items, nor the reverse.
    const eligible = (await preview(hub, s)).json.confirmToken as string;
    expect((await apply(hub, s, eligible, { itemIds: [a.id, b.id] })).status).toBe(409);
    const listed = (await preview(hub, s, { itemIds: [a.id, b.id] })).json.confirmToken as string;
    expect((await apply(hub, s, listed)).status).toBe(409);
    expect(snapshot(hub, [a.sha, b.sha])).toBe(before);
    // The trash moved after the preview (an item was restored): the whole request is refused and nothing at all is deleted, not even the other item.
    const old = (await preview(hub, s)).json.confirmToken as string;
    expect((await call(hub, s, 'POST', `${B}/items/${b.id}/restore`)).status).toBe(200);
    const restoredAt = snapshot(hub, [a.sha, b.sha]);
    const refused = await apply(hub, s, old);
    expect([refused.status, refused.json.error.code]).toEqual([409, 'conflict']);
    expect(snapshot(hub, [a.sha, b.sha])).toBe(restoredAt);
    expect(count(hub, 'items')).toBe(2);
    expect(existsSync(blobFile(hub, a.sha))).toBe(true);
    // A live item is never purgeable, however it is named.
    expect((await preview(hub, s, { itemIds: [b.id] })).status).toBe(400);
  });

  it('a token is bound to the session that previewed it', async () => {
    const { hub, s, a, b } = await world();
    const other = await hub.signIn();
    const token = (await preview(hub, s)).json.confirmToken as string;
    const before = snapshot(hub, [a.sha, b.sha]);
    expect((await apply(hub, other, token)).status).toBe(403);
    expect(snapshot(hub, [a.sha, b.sha])).toBe(before);
    // It was spent by the foreign attempt.
    expect((await apply(hub, s, token)).status).toBe(403);
    expect(count(hub, 'items')).toBe(2);
  });

  it('needs step-up on both steps: a session that never confirmed the password and a lapsed one are refused', async () => {
    const { hub, s, a, b } = await world();
    const created = createSession(hub.hub.hub.db, { ownerId: hub.ownerId, kind: 'cookie', now: hub.clock.t, steppedUp: false });
    const unstepped: Signed = { cookie: created.token, csrf: created.csrfToken!, body: {}, setCookie: '', res: undefined as never };
    const before = snapshot(hub, [a.sha, b.sha]);
    for (const res of [await preview(hub, unstepped), await apply(hub, unstepped, 'x'.repeat(43))]) {
      expect([res.status, res.json.error.code]).toEqual([403, 'step-up-required']);
    }
    const token = (await preview(hub, s)).json.confirmToken as string;
    hub.clock.t += STEP_UP_WINDOW_MS + 1;
    const lapsed = await apply(hub, s, token);
    expect([lapsed.status, lapsed.json.error.code]).toEqual([403, 'step-up-required']);
    expect(snapshot(hub, [a.sha, b.sha]).split('"audit_outbox"')[0]).toBe(before.split('"audit_outbox"')[0]);
    expect(count(hub, 'items')).toBe(2);
    expect(existsSync(blobFile(hub, a.sha)) && existsSync(blobFile(hub, b.sha))).toBe(true);
    // After the password again, the same selection can be previewed and applied.
    const fresh = await hub.signIn();
    const good = (await preview(hub, fresh)).json.confirmToken as string;
    expect((await apply(hub, fresh, good)).status).toBe(200);
  });

  it('needs an owner credential and a CSRF token on both steps: anonymous 401, a device 403, no CSRF 403', async () => {
    const { hub, s, a, b } = await world();
    const device = (await enrolled(hub, s)).token;
    const before = snapshot(hub, [a.sha, b.sha]);
    for (const [route, body] of [[`${B}/purge/preview`, {}], [`${B}/purge`, { confirmToken: 'x'.repeat(43) }]] as const) {
      expect((await hub.call('POST', route, { noOrigin: true, body })).status).toBe(401);
      expect((await hub.call('POST', route, { bearer: device, noOrigin: true, body })).status).toBe(403);
      expect((await hub.call('POST', route, { cookie: s.cookie, body })).status).toBe(403);
    }
    expect(snapshot(hub, [a.sha, b.sha])).toBe(before);
  });

  it('writes exactly one item-purged audit row with counts only, and a blob-gc-applied row for the sweep', async () => {
    const { hub, s } = await world();
    const token = (await preview(hub, s)).json.confirmToken as string;
    const done = await apply(hub, s, token);
    expect(done.status).toBe(200);
    const rows = hub.hub.hub.db.prepare("SELECT event, actor_kind, detail_json FROM audit_events WHERE event IN ('savesphere.item-purged', 'blobs.gc-applied') ORDER BY seq").all() as Array<{ event: string; actor_kind: string; detail_json: string }>;
    expect(rows.map((r) => r.event)).toEqual(['savesphere.item-purged', 'blobs.gc-applied']);
    expect(rows.every((r) => r.actor_kind === 'owner')).toBe(true);
    expect(JSON.parse(rows[0]!.detail_json)).toMatchObject({ items: 2, attachments: 2 });
    expect(JSON.parse(rows[1]!.detail_json)).toMatchObject({ deleted: 2, trigger: 'purge' });
    expect(rows.map((r) => r.detail_json).join('')).not.toMatch(/Alpha|Beta|\.txt|alpha bytes|beta bytes/);
  });
});
