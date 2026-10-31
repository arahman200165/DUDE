import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PASSAGE_FIELD_KINDS as PORTABLE_PASSAGE_FIELD_KINDS } from '@dude/savesphere';
import { PASSAGE_FIELD_KINDS as DOC_PASSAGE_FIELD_KINDS, updateToBase64 } from '@dude/savesphere-doc';
import { FEED_ENTITY_KINDS, readFeed } from '../change-feed.js';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../../savesphere-db/open.js';
import type { SaveSphereDb } from '../../savesphere-db/open.js';
import { OWNER } from '../notes-fixture.js';
import { addParagraph, addWikilink, blocksOf, replica } from './doc-test-helpers.js';
import { createHubSaveSphere } from './wire.js';
import type { HubSaveSphere } from './wire.js';

/** The shared wiring of Milestone 867: one `NotesServices`, the document store on its context, and the lists that must not drift apart. */
let open: { sdb: SaveSphereDb; ss: HubSaveSphere } | undefined;
afterEach(() => {
  open?.ss.docs.dispose();
  open?.sdb.close();
  open = undefined;
});

function start(): { sdb: SaveSphereDb; ss: HubSaveSphere; clock: { t: number } } {
  const opened = openSaveSphereDb(hubPaths(mkdtempSync(path.join(os.tmpdir(), 'ss-wire-'))));
  if (opened.status !== 'ready') throw new Error('expected ready');
  const clock = { t: Date.parse('2026-10-31T12:00:00.000Z') };
  const ss = createHubSaveSphere({ db: opened.store.db, hubDb: () => { throw new Error('no hub db in this spec'); }, auditWriter: () => undefined, now: () => clock.t });
  open = { sdb: opened.store, ss };
  return { sdb: opened.store, ss, clock };
}

describe('the savesphere lists the portable packages duplicate', () => {
  it('has one passage field kind list in @dude/savesphere and in @dude/savesphere-doc', () => {
    expect([...PORTABLE_PASSAGE_FIELD_KINDS]).toEqual([...DOC_PASSAGE_FIELD_KINDS]);
  });
});

describe('createHubSaveSphere', () => {
  it('gives a new note its empty body in the creating transaction, and a file none', () => {
    const { sdb, ss } = start();
    const note = ss.notes.items.create({ type: 'note', title: 'N' }, OWNER);
    expect(sdb.db.prepare('SELECT last_seq FROM doc_state WHERE item_id = ?').get(note.id)).toEqual({ last_seq: 0 });
    const file = ss.notes.items.create({ type: 'file', title: 'F' }, OWNER);
    expect(sdb.db.prepare('SELECT COUNT(*) AS n FROM doc_state WHERE item_id = ?').get(file.id)).toEqual({ n: 0 });
  });

  it('writes the materializer\'s doc row through the one feed with the kind the services own', () => {
    const { ss, sdb } = start();
    expect(FEED_ENTITY_KINDS).toContain('doc');
    const note = ss.notes.items.create({ type: 'note' }, OWNER);
    const before = readFeed(sdb.db, 0).nextSeq;
    ss.docs.applyUpdate(note.id, replica().edit((f) => { addParagraph(f, 'b1', 'hello'); })[0]!, null);
    ss.docs.materializer.run(note.id);
    const entries = readFeed(sdb.db, before).entries;
    expect(entries).toMatchObject([{ entityKind: 'doc', entityId: note.id, op: 'upsert', revision: 1, deviceId: null }]);
    expect(sdb.db.prepare("SELECT COUNT(*) AS n FROM tombstones WHERE entity_kind = 'doc'").get()).toEqual({ n: 0 });
  });

  it('moves updated_at on a client body edit and leaves the revision, but not on the Hub\'s own repair', () => {
    const { ss, sdb, clock } = start();
    const note = ss.notes.items.create({ type: 'note' }, OWNER);
    clock.t += 60_000;
    ss.docs.applyUpdate(note.id, replica().edit((f) => { addParagraph(f, 'b1', 'hello'); })[0]!, 'device-a');
    const edited = ss.notes.items.get(note.id)!;
    expect(edited.updatedAt).toBe(new Date(clock.t).toISOString());
    expect(edited.revision).toBe(1);
    // duplicate block ids are repaired on the next open and stored as a Hub-authored update: not an edit of the owner's
    const forked = replica(ss.docs.getState(note.id).state).edit((f) => { addParagraph(f, 'b1', 'copy', 0); });
    clock.t += 60_000;
    ss.docs.applyUpdate(note.id, forked[0]!, 'device-b');
    const touched = ss.notes.items.get(note.id)!.updatedAt;
    expect(touched).toBe(new Date(clock.t).toISOString());
    clock.t += 60_000;
    ss.docs.evict(note.id);
    ss.docs.getState(note.id);
    expect(sdb.db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE item_id = ? AND origin = 'hub-repair'").get(note.id)).toEqual({ n: 1 });
    expect(ss.notes.items.get(note.id)!.updatedAt).toBe(touched);
  });

  it('derives wikilinks through the same links service the routes use, and copies a body into a conflict copy', () => {
    const { ss, sdb, clock } = start();
    const target = ss.notes.items.create({ type: 'note', title: 'Target' }, OWNER);
    const source = ss.notes.items.create({ type: 'note', title: 'Source', tags: Array.from({ length: 30 }, (_, i) => `t${i}`) }, OWNER);
    const author = replica();
    const updates = author.edit((f) => { addWikilink(addParagraph(f, 'blk', 'see '), target.id, 'Target'); });
    for (const update of updates) ss.docs.applyUpdate(source.id, update, null);
    ss.docs.materializer.run(source.id);
    expect(ss.notes.links.backlinks(target.id).links).toMatchObject([{ fromItemId: source.id, fromBlockId: 'blk', kind: 'wikilink' }]);

    const names = (prefix: string): string[] => Array.from({ length: 15 }, (_, i) => `${prefix}${i}`);
    const base = Array.from({ length: 30 }, (_, i) => `t${i}`);
    ss.notes.items.update(source.id, { basedOnRevision: 1, patch: { tags: [...base, ...names('a')] } }, { kind: 'device', id: 'device-a' });
    clock.t += 10_000;
    const result = ss.notes.items.update(source.id, { basedOnRevision: 1, patch: { tags: [...base, ...names('b')] }, at: new Date(clock.t).toISOString() }, { kind: 'device', id: 'device-b' });
    expect(result.status).toBe('conflict-copied');
    const copy = result.conflictCopyId!;
    expect(sdb.db.prepare('SELECT state, last_seq FROM doc_state WHERE item_id = ?').get(copy)).toMatchObject({ last_seq: 1 });
    expect(sdb.db.prepare('SELECT origin, device_id FROM doc_updates WHERE item_id = ?').all(copy)).toEqual([{ origin: 'restore', device_id: null }]);
    expect(updateToBase64(ss.docs.getState(copy).state)).toBe(updateToBase64(ss.docs.getState(source.id).state));
    ss.docs.materializer.run(copy);
    expect(blocksOf(sdb.db, copy)).toHaveLength(1);
    expect(blocksOf(sdb.db, copy)[0]!.text).toMatch(/^see/);
  });
});
