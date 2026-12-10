import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { Value } from 'typebox/value';
import { createHubClient, HubApiError } from '@dude-devtools/api-client';
import type { HubTransport } from '@dude-devtools/api-client';
import {
  SAVESPHERE_DOC_BATCH_CEILING_BYTES, SAVESPHERE_DOC_UPDATE_CEILING_BYTES, SaveSphereCollectionTreeResponse, SaveSphereDocPullResponse, SaveSphereDocStateResponse, SaveSphereErrorEnvelope,
  SaveSphereFeedResponse, SaveSphereItem, SaveSphereItemPage, SaveSphereItemUpdateResult,
} from '@dude-devtools/contracts/hub';
import { createNoteDoc, updateFromBase64, updateToBase64 } from '@dude-devtools/savesphere-doc';
import { ensureLayout } from '../config/data-dir.js';
import { openSaveSphereDb } from '../savesphere-db/open.js';
import type { SaveSphereDb } from '../savesphere-db/open.js';
import { addParagraph, addWikilink, blocksOf, replica } from '../savesphere/docs/doc-test-helpers.js';
import { createHubSaveSphere } from '../savesphere/docs/wire.js';
import type { HubSaveSphere } from '../savesphere/docs/wire.js';
import { audit, listAudit } from '../security/audit.js';
import { startAuthHub } from './auth-test-helpers.js';
import type { ApiResult, AuthHub, Signed } from './auth-test-helpers.js';
import { enrolled } from './device-test-helpers.js';
import { request, tempDir } from './test-helpers.js';

/**
 * The SaveSphere notes-core routes (32-SS2, Milestone 867) against the real Hub over a real savesphere.db, the shared notes services and the document
 * store: credentials, validation, the merge outcomes, the document ceilings and the audit trail. The service rules themselves are specced in `savesphere/`.
 */
const STATE_LIMIT = 40_000;
const B = '/savesphere';

describe('SaveSphere routes', () => {
  let h: AuthHub;
  let owner: Signed;
  let sdb: SaveSphereDb;
  let ss: HubSaveSphere;
  let bearer: string;

  beforeAll(async () => {
    const root = tempDir('hub-savesphere-routes-');
    const opened = openSaveSphereDb(ensureLayout(root));
    if (opened.status !== 'ready') throw new Error('savesphere.db not ready');
    sdb = opened.store;
    ss = createHubSaveSphere({ db: sdb.db, hubDb: () => h.hub.hub.db, auditWriter: (input) => audit(h.hub.hub.db, input), limits: { stateBytes: STATE_LIMIT } });
    h = await startAuthHub({ dataRoot: root, saveSphereDocs: { store: ss.docs }, saveSphereNotes: { services: ss.notes } });
    owner = await h.signIn();
    const { token } = await enrolled(h, owner);
    bearer = (await h.call('POST', '/auth/owner/bearer', { bearer: token, body: { password: 'a very long password' } })).json.accessToken as string;
  });
  afterAll(async () => {
    await h.close();
    ss.docs.dispose();
    sdb.close();
  });

  const call = (method: string, path: string, body?: unknown, who: Signed = owner): Promise<ApiResult> =>
    h.call(method, path, { cookie: who.cookie, csrf: who.csrf, ...(body === undefined ? {} : { body }) });
  const ok = async (method: string, path: string, body?: unknown, status = 200): Promise<any> => {
    const res = await call(method, path, body);
    expect(res.status, `${method} ${path} ${res.raw.body.slice(0, 300)}`).toBe(status);
    return res.json;
  };
  const reasonOf = (res: ApiResult): unknown => (res.json as { error?: { reason?: string } }).error?.reason;
  const newItem = async (title = 'Note', extra: Record<string, unknown> = {}): Promise<any> => ok('POST', `${B}/items`, { type: 'note', title, ...extra }, 201);
  const names = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
  const rows = (sql: string): any[] => sdb.db.prepare(sql).all() as any[];

  describe('credentials', () => {
    it('refuses an anonymous caller, a cookie without the CSRF token and a device token on every family', async () => {
      const item = await newItem('Guarded');
      const device = (await enrolled(h, owner)).token;
      const probes: Array<[string, string, unknown?]> = [
        ['GET', `${B}/items`], ['POST', `${B}/items`, { type: 'note' }], ['GET', `${B}/items/${item.id}`], ['GET', `${B}/collections`], ['GET', `${B}/tags`],
        ['GET', `${B}/feed`], ['GET', `${B}/items/${item.id}/doc`], ['POST', `${B}/links`, { fromItemId: 'a', toItemId: 'b', kind: 'related' }],
      ];
      for (const [method, path, body] of probes) {
        const anonymous = await h.call(method, path, { noOrigin: true, ...(body === undefined ? {} : { body }) });
        expect(anonymous.status, `anonymous ${method} ${path}`).toBe(401);
        if (method !== 'GET') {
          const noCsrf = await h.call(method, path, { cookie: owner.cookie, ...(body === undefined ? {} : { body }) });
          expect(noCsrf.status, `no csrf ${method} ${path}`).toBe(403);
        }
        const asDevice = await h.call(method, path, { bearer: device, noOrigin: true, ...(body === undefined ? {} : { body }) });
        expect(asDevice.status, `device ${method} ${path}`).toBe(403);
      }
      expect(rows('SELECT COUNT(*) AS n FROM items WHERE title = \'Guarded\'')).toEqual([{ n: 1 }]);
    });

    it('accepts the owner bearer as well as the cookie', async () => {
      const created = await h.call('POST', `${B}/items`, { bearer, noOrigin: true, body: { type: 'note', title: 'By bearer' } });
      expect(created.status).toBe(201);
      expect((await h.call('GET', `${B}/items/${created.json.id}`, { bearer, noOrigin: true })).status).toBe(200);
    });
  });

  describe('items', () => {
    it('creates a note with its empty body, reads it back and refuses a vault type, a bad shape and an unknown id', async () => {
      const created = await newItem('First', { tags: ['Alpha'], pinned: true });
      expect(Value.Check(SaveSphereItem, created)).toBe(true);
      expect(created).toMatchObject({ type: 'note', title: 'First', pinned: true, tags: ['alpha'], revision: 1, trashedAt: null, needsReview: false, deletedEdit: false });
      expect(rows(`SELECT last_seq FROM doc_state WHERE item_id = '${created.id}'`)).toEqual([{ last_seq: 0 }]);
      expect(await ok('GET', `${B}/items/${created.id}`)).toEqual(created);

      for (const type of ['secure-note', 'credential', 'id-record']) {
        const res = await call('POST', `${B}/items`, { type });
        expect([res.status, reasonOf(res)], type).toEqual([400, 'vault-type']);
      }
      expect((await call('POST', `${B}/items`, { type: 'folder' })).status).toBe(400);
      expect((await call('POST', `${B}/items`, { type: 'note', surprise: 1 })).status).toBe(400);
      expect((await call('POST', `${B}/items`, { type: 'note', title: 'x'.repeat(301) })).status).toBe(400);
      const missing = await call('GET', `${B}/items/nope`);
      expect([missing.status, reasonOf(missing)]).toEqual([404, 'not-found']);
      expect(Value.Check(SaveSphereErrorEnvelope, missing.json)).toBe(true);
      const again = await call('POST', `${B}/items`, { id: created.id, type: 'note' });
      expect([again.status, reasonOf(again)]).toEqual([409, 'exists']);
    });

    it('lists with filters and a keyset cursor, hiding the archived and the trashed by default', async () => {
      const tag = `list-${Date.now()}`;
      const made = [];
      for (let i = 0; i < 5; i += 1) made.push(await newItem(`L${i}`, { tags: [tag] }));
      await ok('PATCH', `${B}/items/${made[0].id}`, { basedOnRevision: 1, patch: { archived: true } });
      await ok('POST', `${B}/items/${made[1].id}/trash`);
      const live = await ok('GET', `${B}/items?tag=${tag}&sort=title&direction=asc&limit=2`);
      expect(Value.Check(SaveSphereItemPage, live)).toBe(true);
      expect(live.items.map((i: any) => i.title)).toEqual(['L2', 'L3']);
      expect(live.nextCursor).not.toBeNull();
      const rest = await ok('GET', `${B}/items?tag=${tag}&sort=title&direction=asc&limit=2&cursor=${encodeURIComponent(live.nextCursor)}`);
      expect(rest.items.map((i: any) => i.title)).toEqual(['L4']);
      expect(rest.nextCursor).toBeNull();
      expect((await ok('GET', `${B}/items?tag=${tag}&archived=true`)).items.map((i: any) => i.title)).toEqual(['L0']);
      expect((await ok('GET', `${B}/items?tag=${tag}&trashed=true&sort=trashed`)).items.map((i: any) => i.title)).toEqual(['L1']);
      expect((await ok('GET', `${B}/items?tag=${tag}&archived=any&trashed=any`)).items).toHaveLength(5);
      expect((await call('GET', `${B}/items?sort=trashed`)).status).toBe(400);
      expect((await call('GET', `${B}/items?type=credential`)).status).toBe(400);
      expect((await call('GET', `${B}/items?cursor=!!`)).status).toBe(400);
    });

    it('applies a current edit as written, merges a stale one and says so', async () => {
      const item = await newItem('Edit', { tags: ['keep'] });
      const first = await ok('PATCH', `${B}/items/${item.id}`, { basedOnRevision: 1, patch: { title: 'Edit 2', tags: ['keep', 'one'] } });
      expect(Value.Check(SaveSphereItemUpdateResult, first)).toBe(true);
      expect(first).toMatchObject({ status: 'applied', item: { title: 'Edit 2', revision: 2, tags: ['keep', 'one'] } });
      const stale = await ok('PATCH', `${B}/items/${item.id}`, { basedOnRevision: 1, patch: { tags: ['keep', 'two'], pinned: true }, at: new Date(Date.now() + 1000).toISOString() });
      expect(stale.status).toBe('merged');
      expect(stale.item.tags).toEqual(['keep', 'one', 'two']);
      expect(stale.item.pinned).toBe(true);
      expect((await ok('PATCH', `${B}/items/${item.id}`, { basedOnRevision: stale.item.revision, patch: { title: 'Edit 2' } })).status).toBe('unchanged');
      // pin and archive are plain patches at the current revision
      expect((await ok('PATCH', `${B}/items/${item.id}`, { basedOnRevision: stale.item.revision, patch: { archived: true, pinned: false } })).item).toMatchObject({ archived: true, pinned: false });
      const future = await call('PATCH', `${B}/items/${item.id}`, { basedOnRevision: 99, patch: { title: 'x' } });
      expect([future.status, reasonOf(future)]).toEqual([400, 'invalid']);
      expect((await call('PATCH', `${B}/items/${item.id}`, { basedOnRevision: 0, patch: {} })).status).toBe(400);
      expect((await call('PATCH', `${B}/items/${item.id}`, { patch: { title: 'x' } })).status).toBe(400);
      expect((await call('PATCH', `${B}/items/nope`, { basedOnRevision: 1, patch: { title: 'x' } })).status).toBe(404);
      const typed = await call('PATCH', `${B}/items/${item.id}`, { basedOnRevision: 1, base: { type: 'file', title: '', pinned: false, archived: false, needsReview: false, trashedAt: null, collectionIds: [], tags: [] }, patch: { title: 'x' } });
      expect([typed.status, reasonOf(typed)]).toEqual([409, 'type-immutable']);
    });

    it('answers 409 with the committed outcome when an edit could only be settled by a conflict copy, and the copy carries the body', async () => {
      const base = names('t', 30);
      const item = await newItem('Shared', { tags: base });
      // Give the original a body the copy must receive.
      const author = replica();
      const updates = author.edit((f) => { addParagraph(f, 'blk-1', 'the original body'); });
      await ok('POST', `${B}/items/${item.id}/doc/updates`, { updates: updates.map((u) => ({ update: updateToBase64(u) })) });
      const baseMeta = { type: 'note', title: 'Shared', pinned: false, archived: false, needsReview: false, trashedAt: null, collectionIds: [], tags: [...base].sort() };
      const current = (await ok('GET', `${B}/items/${item.id}`)).revision;
      await ok('PATCH', `${B}/items/${item.id}`, { basedOnRevision: current, patch: { tags: [...base, ...names('a', 15)] } });
      const res = await call('PATCH', `${B}/items/${item.id}`, { basedOnRevision: current, base: baseMeta, patch: { tags: [...base, ...names('b', 15)] }, at: new Date(Date.now() + 5000).toISOString() });
      expect([res.status, reasonOf(res)]).toEqual([409, 'revision-conflict']);
      expect(Value.Check(SaveSphereErrorEnvelope, res.json)).toBe(true);
      const outcome = res.json.outcome;
      expect(outcome.status).toBe('conflict-copied');
      const copyId = outcome.conflictCopyId as string;
      expect((await ok('GET', `${B}/items/${copyId}`))).toMatchObject({ needsReview: true, conflictOf: item.id, title: 'Shared' });
      const queue = await ok('GET', `${B}/needs-review`);
      expect(queue.items.map((i: any) => i.id)).toContain(copyId);
      // The body went with the copy.
      const copyDoc = await ok('GET', `${B}/items/${copyId}/doc`);
      const probe = createNoteDoc();
      Y.applyUpdate(probe, updateFromBase64(copyDoc.state));
      expect(Y.encodeStateAsUpdate(probe)).toEqual(Y.encodeStateAsUpdate(author.doc));
      expect(copyDoc.seq).toBe(1);
      expect((await ok('GET', `${B}/items/${copyId}/doc/updates?afterSeq=0`)).updates).toHaveLength(1);
      ss.docs.materializer.run(copyId);
      expect(blocksOf(sdb.db, copyId).map((b) => b.text)).toEqual(['the original body']);
      // Resolving the review clears the flag.
      expect((await ok('POST', `${B}/items/${copyId}/resolve-review`)).needsReview).toBe(false);
      expect((await ok('GET', `${B}/needs-review`)).items.map((i: any) => i.id)).not.toContain(copyId);
    });

    it('trashes and restores, and an edit that reaches the trash is kept there with the flags set', async () => {
      const item = await newItem('Trashy');
      const trashed = await ok('POST', `${B}/items/${item.id}/trash`);
      expect(trashed).toMatchObject({ revision: 2 });
      expect(trashed.trashedAt).not.toBeNull();
      expect((await ok('POST', `${B}/items/${item.id}/trash`)).revision).toBe(2);
      expect((await ok('GET', `${B}/items?trashed=true`)).items.map((i: any) => i.id)).toContain(item.id);
      expect((await ok('GET', `${B}/items`)).items.map((i: any) => i.id)).not.toContain(item.id);
      // A body edit applied to the trashed item: kept in the trash, flagged (PD-159).
      const author = replica();
      await ok('POST', `${B}/items/${item.id}/doc/updates`, { updates: author.edit((f) => { addParagraph(f, 'b1', 'late edit'); }).map((u) => ({ update: updateToBase64(u) })) });
      const flagged = await ok('GET', `${B}/items/${item.id}`);
      expect(flagged).toMatchObject({ deletedEdit: true, needsReview: true });
      expect(flagged.trashedAt).not.toBeNull();
      expect((await ok('GET', `${B}/needs-review`)).items.map((i: any) => i.id)).toContain(item.id);
      const restored = await ok('POST', `${B}/items/${item.id}/restore`);
      expect(restored).toMatchObject({ trashedAt: null, deletedEdit: false, needsReview: true });
      expect((await ok('POST', `${B}/items/${item.id}/restore`)).revision).toBe(restored.revision);
      expect((await call('POST', `${B}/items/nope/trash`)).status).toBe(404);
    });

    it('moves updated_at on a body edit without making metadata edits stale', async () => {
      const item = await newItem('Typing');
      const before = (await ok('GET', `${B}/items/${item.id}`)).updatedAt;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await ok('POST', `${B}/items/${item.id}/doc/updates`, { updates: replica().edit((f) => { addParagraph(f, 'b1', 'hi'); }).map((u) => ({ update: updateToBase64(u) })) });
      const after = await ok('GET', `${B}/items/${item.id}`);
      expect(after.updatedAt > before).toBe(true);
      expect(after.revision).toBe(1);
    });
  });

  describe('collections, membership and tags', () => {
    it('builds a tree, refuses a cycle, lists members and trashes and restores a subtree', async () => {
      const nb = await ok('POST', `${B}/collections`, { name: 'Notebook' }, 201);
      const child = await ok('POST', `${B}/collections`, { name: 'Child', parentId: nb.id }, 201);
      const grand = await ok('POST', `${B}/collections`, { name: 'Grand', parentId: child.id }, 201);
      expect([nb.kind, child.kind]).toEqual(['notebook', 'collection']);
      const tree = await ok('GET', `${B}/collections/tree`);
      expect(Value.Check(SaveSphereCollectionTreeResponse, tree)).toBe(true);
      const root = tree.collections.find((c: any) => c.id === nb.id);
      expect(root.children.map((c: any) => c.id)).toEqual([child.id]);
      expect(root.children[0].children.map((c: any) => c.id)).toEqual([grand.id]);
      expect((await ok('GET', `${B}/collections`)).collections.map((c: any) => c.id)).toEqual(expect.arrayContaining([nb.id, child.id, grand.id]));

      const cycle = await call('PATCH', `${B}/collections/${nb.id}`, { parentId: grand.id });
      expect([cycle.status, reasonOf(cycle)]).toEqual([409, 'cycle']);
      expect((await call('PATCH', `${B}/collections/${nb.id}`, {})).status).toBe(400);
      expect((await call('PATCH', `${B}/collections/${nb.id}`, { name: '   ' })).status).toBe(400);
      expect(await ok('PATCH', `${B}/collections/${grand.id}`, { name: 'Renamed', parentId: nb.id })).toMatchObject({ name: 'Renamed', parentId: nb.id });
      expect((await call('PATCH', `${B}/collections/nope`, { name: 'x' })).status).toBe(404);

      const item = await newItem('Member');
      expect(await ok('PUT', `${B}/collections/${child.id}/items/${item.id}`)).toEqual({ added: true });
      expect(await ok('PUT', `${B}/collections/${child.id}/items/${item.id}`)).toEqual({ added: false });
      expect((await ok('GET', `${B}/collections/${nb.id}/items?includeDescendants=true`)).items.map((i: any) => i.id)).toEqual([item.id]);
      expect((await ok('GET', `${B}/collections/${nb.id}/items`)).items).toEqual([]);
      expect((await ok('GET', `${B}/items/${item.id}`)).collectionIds).toEqual([child.id]);
      expect((await call('GET', `${B}/collections/nope/items`)).status).toBe(404);
      expect((await call('PUT', `${B}/collections/${child.id}/items/nope`)).status).toBe(404);
      expect(await ok('DELETE', `${B}/collections/${child.id}/items/${item.id}`)).toEqual({ removed: true });
      expect(await ok('DELETE', `${B}/collections/${child.id}/items/${item.id}`)).toEqual({ removed: false });

      const ordered = await ok('POST', `${B}/collections/reorder`, { parentId: nb.id, orderedIds: [grand.id, child.id] });
      expect(ordered.collections.map((c: any) => c.id).slice(0, 2)).toEqual([grand.id, child.id]);
      expect((await ok('POST', `${B}/collections/${nb.id}/trash`)).trashedAt).not.toBeNull();
      expect((await ok('GET', `${B}/collections`)).collections.map((c: any) => c.id)).not.toContain(child.id);
      expect((await ok('GET', `${B}/collections?includeTrashed=true`)).collections.map((c: any) => c.id)).toContain(child.id);
      expect((await ok('POST', `${B}/collections/${nb.id}/restore`)).trashedAt).toBeNull();
    });

    it('tags an item, counts, renames, refuses a clash, merges and untags', async () => {
      const a = await newItem('Tagged A');
      const b = await newItem('Tagged B');
      expect(await ok('POST', `${B}/items/${a.id}/tags`, { name: '#Topic-One' })).toEqual({ added: true });
      expect(await ok('POST', `${B}/items/${a.id}/tags`, { name: 'topic-one' })).toEqual({ added: false });
      await ok('POST', `${B}/items/${b.id}/tags`, { name: 'topic-two' });
      await ok('POST', `${B}/items/${b.id}/tags`, { name: 'topic-one' });
      const tags = (await ok('GET', `${B}/tags`)).tags as any[];
      const one = tags.find((t) => t.name === 'topic-one');
      const two = tags.find((t) => t.name === 'topic-two');
      expect(one.itemCount).toBe(2);
      const clash = await call('PATCH', `${B}/tags/${two.id}`, { name: 'Topic-One' });
      expect([clash.status, reasonOf(clash)]).toEqual([409, 'tag-exists']);
      expect((await ok('PATCH', `${B}/tags/${two.id}`, { name: 'Topic-Three' })).name).toBe('topic-three');
      const merged = await ok('POST', `${B}/tags/${two.id}/merge`, { targetId: one.id });
      expect(merged.moved).toBe(1);
      expect((await ok('GET', `${B}/items/${b.id}`)).tags).toEqual(['topic-one']);
      expect(await ok('DELETE', `${B}/items/${a.id}/tags/${encodeURIComponent('Topic-One')}`)).toEqual({ removed: true });
      expect(await ok('DELETE', `${B}/items/${a.id}/tags/topic-one`)).toEqual({ removed: false });
      expect((await call('POST', `${B}/items/nope/tags`, { name: 'x' })).status).toBe(404);
      expect((await call('POST', `${B}/items/${a.id}/tags`, { name: 'bad,name' })).status).toBe(400);
      expect((await call('PATCH', `${B}/tags/nope`, { name: 'x' })).status).toBe(404);
    });
  });

  describe('links and backlinks', () => {
    it('creates a manual link idempotently, lists and relabels it, and removes it', async () => {
      const from = await newItem('From');
      const to = await newItem('To');
      const link = await ok('POST', `${B}/links`, { fromItemId: from.id, toItemId: to.id, kind: 'related', label: 'see also' }, 201);
      expect(link).toMatchObject({ kind: 'related', source: 'manual', fromItemId: from.id, toItemId: to.id, label: 'see also' });
      expect((await ok('POST', `${B}/links`, { fromItemId: from.id, toItemId: to.id, kind: 'related', label: 'see also' }, 201)).id).toBe(link.id);
      expect((await ok('GET', `${B}/items/${from.id}/links`)).links.map((l: any) => l.id)).toEqual([link.id]);
      const back = await ok('GET', `${B}/items/${to.id}/backlinks`);
      expect(back.links).toMatchObject([{ linkId: link.id, fromItemId: from.id, fromTitle: 'From', kind: 'related', fromTrashed: false }]);
      expect((await ok('PATCH', `${B}/links/${link.id}`, { label: null })).label).toBeNull();
      // a trashed source is hidden unless asked for
      await ok('POST', `${B}/items/${from.id}/trash`);
      expect((await ok('GET', `${B}/items/${to.id}/backlinks`)).links).toEqual([]);
      expect((await ok('GET', `${B}/items/${to.id}/backlinks?includeTrashed=true`)).links).toHaveLength(1);
      expect(await ok('DELETE', `${B}/links/${link.id}`)).toEqual({ ok: true });
      expect((await call('DELETE', `${B}/links/${link.id}`)).status).toBe(404);
      expect((await call('POST', `${B}/links`, { fromItemId: from.id, toItemId: from.id, kind: 'related' })).status).toBe(400);
      expect((await call('POST', `${B}/links`, { fromItemId: from.id, toItemId: to.id, kind: 'conflict-of' })).status).toBe(400);
      expect((await call('POST', `${B}/links`, { fromItemId: from.id, toItemId: '0199abcd-ef01-7123-8abc-0123456789ab', kind: 'related' })).status).toBe(404);
      expect((await call('GET', `${B}/items/nope/backlinks`)).status).toBe(404);
      expect((await call('GET', `${B}/items/nope/links`)).status).toBe(404);
    });

    it('turns a wikilink in a pushed body into a backlink with the source block as its anchor', async () => {
      const target = await newItem('Wiki target');
      const source = await newItem('Wiki source');
      const author = replica();
      const updates = author.edit((f) => {
        const p = addParagraph(f, 'blk-link', 'see ');
        addWikilink(p, target.id, 'Wiki target');
      });
      await ok('POST', `${B}/items/${source.id}/doc/updates`, { updates: updates.map((u) => ({ update: updateToBase64(u) })) });
      ss.docs.materializer.flush();
      const back = await ok('GET', `${B}/items/${target.id}/backlinks`);
      expect(back.links).toMatchObject([{ fromItemId: source.id, fromTitle: 'Wiki source', fromBlockId: 'blk-link', kind: 'wikilink', source: 'wikilink' }]);
      expect((await ok('GET', `${B}/items/${target.id}/backlinks?blockId=other`)).links).toEqual([]);
      expect((await ok('GET', `${B}/items/${source.id}/links`)).links).toMatchObject([{ kind: 'wikilink', toItemId: target.id }]);
    });
  });

  describe('documents', () => {
    it('serves the snapshot, takes pushes, numbers them and pulls them after a cursor', async () => {
      const item = await newItem('Doc');
      const empty = await ok('GET', `${B}/items/${item.id}/doc`);
      expect(Value.Check(SaveSphereDocStateResponse, empty)).toBe(true);
      expect(empty).toMatchObject({ itemId: item.id, seq: 0 });

      const author = replica();
      const first = author.edit((f) => { addParagraph(f, 'b1', 'one'); });
      const second = author.edit((f) => { addParagraph(f, 'b2', 'two'); });
      const pushed = await ok('POST', `${B}/items/${item.id}/doc/updates`, { updates: [...first, ...second].map((u) => ({ update: updateToBase64(u) })) });
      expect(pushed).toEqual({ results: [{ seq: 1, duplicate: false }, { seq: 2, duplicate: false }], lastSeq: 2 });
      // A replay changes nothing and takes no number.
      expect((await ok('POST', `${B}/items/${item.id}/doc/updates`, { updates: [{ update: updateToBase64(first[0]!) }] })).results).toEqual([{ seq: 2, duplicate: true }]);

      const state = await ok('GET', `${B}/items/${item.id}/doc`);
      expect(state.seq).toBe(2);
      const mirror = createNoteDoc();
      Y.applyUpdate(mirror, updateFromBase64(state.state));
      expect(Y.encodeStateVector(mirror)).toEqual(Y.encodeStateVector(author.doc));

      const page = await ok('GET', `${B}/items/${item.id}/doc/updates?afterSeq=0&limit=1`);
      expect(Value.Check(SaveSphereDocPullResponse, page)).toBe(true);
      expect(page).toMatchObject({ lastSeq: 2, hasMore: true, updates: [{ seq: 1, origin: 'client', deviceId: null }] });
      const rest = await ok('GET', `${B}/items/${item.id}/doc/updates?afterSeq=1`);
      expect(rest).toMatchObject({ hasMore: false, updates: [{ seq: 2 }] });
      expect((await ok('GET', `${B}/items/${item.id}/doc/updates?afterSeq=2`)).updates).toEqual([]);
    });

    it('drops a writer-supplied passage and link: only what the merged body contains is stored', async () => {
      const item = await newItem('Trust');
      const updates = replica().edit((f) => { addParagraph(f, 'real', 'the real text'); });
      await ok('POST', `${B}/items/${item.id}/doc/updates`, {
        updates: updates.map((u) => ({ update: updateToBase64(u), passages: [{ blockId: 'planted', fieldKind: 'paragraph', text: 'planted text' }], links: [{ blockId: 'real', targetItemId: item.id }] })),
      });
      ss.docs.materializer.flush();
      expect(blocksOf(sdb.db, item.id).map((b) => [b.block_id, b.text])).toEqual([['real', 'the real text']]);
      expect(rows(`SELECT COUNT(*) AS n FROM links WHERE from_item_id = '${item.id}'`)).toEqual([{ n: 0 }]);
    });

    it('refuses an update over 256 KiB, a batch over 512 KiB and a document over its ceiling, each a typed 413, storing nothing', async () => {
      const item = await newItem('Ceilings');
      const huge = (bytes: number) => replica().edit((f) => { addParagraph(f, 'big', 'x'.repeat(bytes)); });
      const big = huge(SAVESPHERE_DOC_UPDATE_CEILING_BYTES + 1024);
      expect(big[0]!.byteLength).toBeGreaterThan(SAVESPHERE_DOC_UPDATE_CEILING_BYTES);
      const tooLarge = await call('POST', `${B}/items/${item.id}/doc/updates`, { updates: [{ update: updateToBase64(big[0]!) }] });
      expect([tooLarge.status, tooLarge.json.error.code, reasonOf(tooLarge)]).toEqual([413, 'payload-too-large', 'update-too-large']);
      expect(Value.Check(SaveSphereErrorEnvelope, tooLarge.json)).toBe(true);

      const batch = [1, 2, 3].map(() => updateToBase64(huge(SAVESPHERE_DOC_UPDATE_CEILING_BYTES - 2048)[0]!));
      const tooBig = await call('POST', `${B}/items/${item.id}/doc/updates`, { updates: batch.map((update) => ({ update })) });
      expect([tooBig.status, reasonOf(tooBig)]).toEqual([413, 'batch-too-large']);
      expect(SAVESPHERE_DOC_BATCH_CEILING_BYTES).toBe(512 * 1024);

      const grows = huge(STATE_LIMIT + 5000);
      const stateTooLarge = await call('POST', `${B}/items/${item.id}/doc/updates`, { updates: [{ update: updateToBase64(grows[0]!) }] });
      expect([stateTooLarge.status, reasonOf(stateTooLarge)]).toEqual([413, 'doc-too-large']);
      expect(rows(`SELECT last_seq FROM doc_state WHERE item_id = '${item.id}'`)).toEqual([{ last_seq: 0 }]);
      expect(rows(`SELECT COUNT(*) AS n FROM doc_updates WHERE item_id = '${item.id}'`)).toEqual([{ n: 0 }]);
      // a request body past the route's own limit is the generic 413
      // (the Hub closes the connection once it has refused the length, so a client may see the 413 or the reset)
      const oversize = await call('POST', `${B}/items/${item.id}/doc/updates`, { updates: [{ update: 'A'.repeat(100), passages: [{ filler: 'y'.repeat(2.5 * 1024 * 1024) }] }] }).catch(() => null);
      if (oversize !== null) expect([oversize.status, oversize.json.error.code]).toEqual([413, 'payload-too-large']);
    });

    it('rejects invalid base64 and undecodable bytes with 400 invalid-update, a file with 409 and an unknown item with 404', async () => {
      const item = await newItem('Bad bytes');
      const notBase64 = await call('POST', `${B}/items/${item.id}/doc/updates`, { updates: [{ update: 'abc' }] });
      expect([notBase64.status, reasonOf(notBase64)]).toEqual([400, 'invalid-update']);
      expect((await call('POST', `${B}/items/${item.id}/doc/updates`, { updates: [{ update: '!!!!' }] })).status).toBe(400);
      expect((await call('POST', `${B}/items/${item.id}/doc/updates`, { updates: [] })).status).toBe(400);
      const garbage = await call('POST', `${B}/items/${item.id}/doc/updates`, { updates: [{ update: Buffer.from('not a yjs update at all').toString('base64') }] });
      expect([garbage.status, reasonOf(garbage)]).toEqual([400, 'invalid-update']);

      const file = await ok('POST', `${B}/items`, { type: 'file', title: 'Attachment' }, 201);
      const fileDoc = await call('GET', `${B}/items/${file.id}/doc`);
      expect([fileDoc.status, reasonOf(fileDoc)]).toEqual([409, 'unsupported-type']);
      expect((await call('GET', `${B}/items/nope/doc`)).status).toBe(404);
      expect((await call('POST', `${B}/items/nope/doc/updates`, { updates: [{ update: 'AAAA' }] })).status).toBe(404);
      expect((await call('GET', `${B}/items/nope/doc/updates`)).status).toBe(404);
      expect((await call('GET', `${B}/items/${item.id}/doc/updates?afterSeq=-1`)).status).toBe(400);
    });
  });

  describe('feed and audit', () => {
    it('reads the metadata feed in order with a cursor, including doc rows and tombstone-free upserts', async () => {
      const start = await ok('GET', `${B}/feed?afterSeq=0&limit=1`);
      expect(Value.Check(SaveSphereFeedResponse, start)).toBe(true);
      const cursor = (await ok('GET', `${B}/feed?limit=1000`)).nextSeq as number;
      const item = await newItem('Feed');
      await ok('POST', `${B}/items/${item.id}/doc/updates`, { updates: replica().edit((f) => { addParagraph(f, 'b1', 'x'); }).map((u) => ({ update: updateToBase64(u) })) });
      ss.docs.materializer.flush();
      const page = await ok('GET', `${B}/feed?afterSeq=${cursor}`);
      expect(page.entries.map((e: any) => [e.entityKind, e.entityId]).filter(([, id]: [string, string]) => id === item.id)).toEqual([['item', item.id], ['doc', item.id]]);
      expect(page.entries.every((e: any, i: number, all: any[]) => i === 0 || e.seq > all[i - 1].seq)).toBe(true);
      const doc = page.entries.find((e: any) => e.entityKind === 'doc');
      expect(doc).toMatchObject({ op: 'upsert', revision: 1, deviceId: null });
      expect(page.hasMore).toBe(false);
      expect((await ok('GET', `${B}/feed?afterSeq=${page.nextSeq}`))).toEqual({ entries: [], nextSeq: page.nextSeq, hasMore: false });
      expect((await call('GET', `${B}/feed?afterSeq=-1`)).status).toBe(400);
      expect((await call('GET', `${B}/feed?limit=0`)).status).toBe(400);
    });

    it('audits item and collection changes with ids and counts only, never a title, a tag or a body', async () => {
      const secret = 'Zebra-Confidential-Title';
      const item = await newItem(secret, { tags: ['zebra-secret-tag'] });
      await ok('PATCH', `${B}/items/${item.id}`, { basedOnRevision: 1, patch: { title: `${secret} again` } });
      await ok('POST', `${B}/items/${item.id}/trash`);
      await ok('POST', `${B}/items/${item.id}/restore`);
      const nb = await ok('POST', `${B}/collections`, { name: 'Zebra-Secret-Notebook' }, 201);
      await ok('PATCH', `${B}/collections/${nb.id}`, { name: 'Zebra-Secret-Notebook 2' });
      await ok('POST', `${B}/items/${item.id}/doc/updates`, { updates: replica().edit((f) => { addParagraph(f, 'b1', 'Zebra-secret-body'); }).map((u) => ({ update: updateToBase64(u) })) });
      const events = listAudit(h.hub.hub.db).filter((row) => row.event.startsWith('savesphere.'));
      for (const event of ['item-created', 'item-updated', 'item-trashed', 'item-restored', 'collection-created', 'collection-updated']) {
        expect(events.map((e) => e.event), event).toContain(`savesphere.${event}`);
      }
      expect(JSON.stringify(events)).not.toMatch(/zebra/i);
      expect(sdb.db.prepare('SELECT COUNT(*) AS n FROM audit_outbox WHERE drained_at IS NULL').get()).toEqual({ n: 0 });
    });
  });

  describe('the typed client', () => {
    it('drives the routes end to end, returns the conflict outcome instead of throwing and exposes the reason of a refusal', async () => {
      const transport: HubTransport = {
        async request(req) {
          const headers: Record<string, string> = { ...req.headers, origin: `https://localhost:${h.hub.port}`, host: `localhost:${h.hub.port}`, cookie: `__Host-dude_session=${owner.cookie}`, 'x-dude-csrf': owner.csrf };
          if (req.body !== undefined) headers['content-type'] = 'application/json';
          const raw = await request(h.hub.port, h.hub.tls.certPem, req.path, { method: req.method, headers, ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }) });
          return { status: raw.status, headers: {}, body: raw.body === '' ? undefined : JSON.parse(raw.body) };
        },
      };
      const client = createHubClient(transport, { clientProtocol: 3, minHubProtocol: 1 });
      const item = await client.saveSphereCreateItem(undefined, { type: 'note', title: 'Typed', tags: names('t', 30) });
      const author = replica();
      const pushed = await client.saveSpherePushDocUpdates(undefined, item.id, author.edit((f) => { addParagraph(f, 'b1', 'typed body'); }).map(updateToBase64));
      expect(pushed.lastSeq).toBe(1);
      expect((await client.saveSphereGetDoc(undefined, item.id)).seq).toBe(1);
      expect((await client.saveSpherePullDocUpdates(undefined, item.id, { afterSeq: 0 })).updates).toHaveLength(1);

      const applied = await client.saveSphereUpdateItem(undefined, item.id, { basedOnRevision: 1, patch: { tags: [...names('t', 30), ...names('a', 15)] } });
      expect(applied.status).toBe('applied');
      const outcome = await client.saveSphereUpdateItem(undefined, item.id, {
        basedOnRevision: 1, patch: { tags: [...names('t', 30), ...names('b', 15)] }, at: new Date(Date.now() + 5000).toISOString(),
        base: { type: 'note', title: 'Typed', pinned: false, archived: false, needsReview: false, trashedAt: null, collectionIds: [], tags: [...names('t', 30)].sort() },
      });
      expect(outcome.status).toBe('conflict-copied');
      expect((await client.saveSphereListNeedsReview(undefined)).items.map((i) => i.id)).toContain(outcome.conflictCopyId);

      const refused = await client.saveSphereCreateItem(undefined, { type: 'credential' }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(HubApiError);
      expect(refused).toMatchObject({ status: 400, code: 'bad-request', reason: 'vault-type' });
      const huge = replica().edit((f) => { addParagraph(f, 'big', 'x'.repeat(SAVESPHERE_DOC_UPDATE_CEILING_BYTES + 1024)); });
      expect(await client.saveSpherePushDocUpdates(undefined, item.id, huge.map(updateToBase64)).catch((e: unknown) => e)).toMatchObject({ status: 413, reason: 'update-too-large' });

      const nb = await client.saveSphereCreateCollection(undefined, { name: 'Client notebook' });
      await client.saveSphereAddCollectionItem(undefined, nb.id, item.id);
      expect((await client.saveSphereListCollectionItems(undefined, nb.id)).items.map((i) => i.id)).toEqual([item.id]);
      expect((await client.saveSphereCollectionTree(undefined)).collections.some((c) => c.id === nb.id)).toBe(true);
      await client.saveSphereAddItemTag(undefined, item.id, 'client-tag');
      expect((await client.saveSphereListTags(undefined)).tags.some((t) => t.name === 'client-tag')).toBe(true);
      expect((await client.saveSphereReadFeed(undefined, { afterSeq: 0, limit: 5 })).entries.length).toBeGreaterThan(0);
      expect((await client.saveSphereListItems(undefined, { tag: 'client-tag', limit: 5 })).items.map((i) => i.id)).toEqual([item.id]);
    });
  });
});

describe('SaveSphere routes without SaveSphere storage', () => {
  it('answer 409 unavailable to the owner and stay gated for everyone else', async () => {
    const h = await startAuthHub({});
    try {
      const owner = await h.signIn();
      const res = await h.call('GET', `${B}/items`, { cookie: owner.cookie, csrf: owner.csrf });
      expect([res.status, (res.json as { error: { reason: string } }).error.reason]).toEqual([409, 'unavailable']);
      expect((await h.call('GET', `${B}/items/x/doc`, { cookie: owner.cookie, csrf: owner.csrf })).status).toBe(409);
      expect((await h.call('GET', `${B}/items`, { noOrigin: true })).status).toBe(401);
    } finally {
      await h.close();
    }
  });
});
