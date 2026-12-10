import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { CaptureEnvelope } from '@dude-devtools/savesphere';
import { noteStateToMarkdown } from '@dude-devtools/savesphere-doc';
import { OWNER_PRINCIPAL, sha256Of } from '../attachments-fixture.js';
import { SaveSphereError } from '../context.js';
import { OWNER } from '../notes-fixture.js';
import { nextKey, openCaptureFixture } from './capture-fixture.js';
import type { CaptureFixture } from './capture-fixture.js';

/** Watched-folder versions (Milestone 910, PD-185, PD-194): the same watched file captured again is a new version of its item, not a new item and not a duplicate. */
const open: CaptureFixture[] = [];
const start = (options: Parameters<typeof openCaptureFixture>[0] = {}): CaptureFixture => {
  const fx = openCaptureFixture(options);
  open.push(fx);
  return fx;
};
afterEach(() => { while (open.length > 0) open.pop()!.close(); });

const caller = { actor: OWNER, principal: OWNER_PRINCIPAL };
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const VK = 'a'.repeat(64);
const VK2 = 'b'.repeat(64);
const watch = (extra: Partial<CaptureEnvelope> = {}): CaptureEnvelope => ({ idempotencyKey: nextKey(), channel: 'watch-folder', versionKey: VK, ...extra });
const markdownOf = (fx: CaptureFixture, itemId: string): string => noteStateToMarkdown(fx.docs.getState(itemId).state);
const refusal = (run: () => unknown): SaveSphereError => {
  try { run(); } catch (error) { if (error instanceof SaveSphereError) return error; throw error; }
  throw new Error('expected a refusal');
};
interface InboxRow { inbox_at: string | null; inbox_reason: string | null; title: string; revision: number }
const inboxOf = (fx: CaptureFixture, id: string): InboxRow => fx.rows<InboxRow>('SELECT inbox_at, inbox_reason, title, revision FROM items WHERE id = ?', id)[0]!;
const versionedAudits = (fx: CaptureFixture): Array<Record<string, unknown>> => fx.outbox().filter((r) => r.event === 'savesphere.capture-versioned').map((r) => JSON.parse(r.payload_json) as Record<string, unknown>);

describe('capture versions: a watched note', () => {
  it('creates the item and its mapping, then edits the SAME item\'s document, then treats identical text as a no-op version', () => {
    const fx = start();
    const first = fx.capture.capture(watch({ text: '# Plan\n\nfirst draft\n\nsecond paragraph' }), caller);
    expect(first.result).toMatchObject({ outcome: 'created', duplicate: false });
    const id = first.result.itemId;
    expect(fx.rows('SELECT version_key, item_id FROM capture_versions')).toEqual([{ version_key: VK, item_id: id }]);
    expect(markdownOf(fx, id)).toContain('first draft');

    // triage the item: a version must never put it back in the inbox
    fx.db.prepare('UPDATE items SET inbox_at = NULL, inbox_reason = NULL WHERE id = ?').run(id);
    fx.advance();
    const idsBefore = fx.rows<{ block_id: string; text: string }>('SELECT block_id, text FROM doc_blocks WHERE item_id = ? ORDER BY ordinal', id);
    const itemsBefore = fx.count('items');
    const inboxBefore = inboxOf(fx, id);

    const second = fx.capture.capture(watch({ text: '# Plan\n\nsecond draft\n\nsecond paragraph' }), caller);
    expect(second.result).toMatchObject({ itemId: id, outcome: 'seen-again', duplicate: false });
    expect(second.replay).toBe(false);
    const md = markdownOf(fx, id);
    expect(md).toContain('second draft');
    expect(md).not.toContain('first draft');
    expect(md).toContain('second paragraph');
    expect(fx.count('items')).toBe(itemsBefore);
    expect(inboxOf(fx, id)).toEqual({ ...inboxBefore });
    expect(inboxOf(fx, id).inbox_at).toBeNull();
    expect(fx.rows<{ origin: string; device_id: string | null }>('SELECT origin, device_id FROM doc_updates WHERE item_id = ? ORDER BY seq DESC LIMIT 1', id)).toEqual([{ origin: 'restore', device_id: null }]);
    // passages follow the edit
    expect(fx.rows<{ text: string }>('SELECT text FROM doc_blocks WHERE item_id = ? ORDER BY ordinal', id).map((r) => r.text)).toContain('second draft');
    // the unchanged head and tail kept their block IDs; the edited block keeps its own too (the live IDs are reused in order)
    const idsAfter = fx.rows<{ block_id: string; text: string }>('SELECT block_id, text FROM doc_blocks WHERE item_id = ? ORDER BY ordinal', id);
    expect(idsAfter.map((r) => r.text)).toEqual(['Plan', 'second draft', 'second paragraph']);
    expect(idsAfter.map((r) => r.block_id)).toEqual(idsBefore.map((r) => r.block_id));
    expect(fx.rows('SELECT kind, channel FROM capture_events WHERE item_id = ? ORDER BY at, id', id)).toEqual([{ kind: 'captured', channel: 'watch-folder' }, { kind: 'seen-again', channel: 'watch-folder' }]);
    expect(versionedAudits(fx)).toEqual([{ itemId: id, channel: 'watch-folder', type: 'note', files: 0, textBytes: Buffer.byteLength('# Plan\n\nsecond draft\n\nsecond paragraph'), changed: true }]);

    // identical text: nothing changes except the event, the receipt and the audit row
    const seq = fx.rows<{ last_seq: number }>('SELECT last_seq FROM doc_state WHERE item_id = ?', id)[0]!.last_seq;
    const feed = fx.count('change_feed');
    const third = fx.capture.capture(watch({ text: '# Plan\n\nsecond draft\n\nsecond paragraph' }), caller);
    expect(third.result).toMatchObject({ itemId: id, outcome: 'seen-again' });
    expect(fx.rows<{ last_seq: number }>('SELECT last_seq FROM doc_state WHERE item_id = ?', id)[0]!.last_seq).toBe(seq);
    expect(fx.count('change_feed')).toBe(feed);
    expect(fx.count('items')).toBe(itemsBefore);
    expect(fx.count('capture_events', "item_id = ? AND kind = 'seen-again'", id)).toBe(2);
    expect(fx.count('capture_receipts')).toBe(3);
    expect(versionedAudits(fx).map((a) => a.changed)).toEqual([true, false]);
    expect(fx.outbox().filter((r) => r.event === 'savesphere.capture-duplicate')).toEqual([]);
    expect(inboxOf(fx, id).inbox_at).toBeNull();
  });

  it('keeps the title and answers a replay of a version key\'s idempotency key with the first receipt', () => {
    const fx = start();
    const id = fx.capture.capture(watch({ text: 'Original title\n\nbody' }), caller).result.itemId;
    const key = nextKey();
    const first = fx.capture.capture({ idempotencyKey: key, channel: 'watch-folder', versionKey: VK, text: 'Different heading\n\nbody' }, caller);
    expect(first.result).toEqual({ itemId: id, key, channel: 'watch-folder', outcome: 'seen-again', duplicate: false });
    expect(inboxOf(fx, id).title).toBe('Original title');
    const edited = markdownOf(fx, id);
    fx.advance();
    const replay = fx.capture.capture({ idempotencyKey: key, channel: 'watch-folder', versionKey: VK, text: 'A third text' }, caller);
    expect(replay).toMatchObject({ replay: true, result: { itemId: id, key, outcome: 'seen-again', duplicate: true } });
    expect(markdownOf(fx, id)).toBe(edited);
    expect(versionedAudits(fx)).toHaveLength(1);
  });

  it('keeps the document as it is when the edit would pass the state ceiling, and still records the version', () => {
    const fx = start({ stateLimit: 6000 });
    const id = fx.capture.capture(watch({ text: 'small' }), caller).result.itemId;
    const before = markdownOf(fx, id);
    const huge = Array.from({ length: 600 }, (_, i) => `**line ${i}** with *words* and \`code\``).join('\n\n');
    const outcome = fx.capture.capture(watch({ text: huge }), caller);
    expect(outcome.result).toMatchObject({ itemId: id, outcome: 'seen-again' });
    expect(markdownOf(fx, id)).toBe(before);
    expect(versionedAudits(fx).map((a) => a.changed)).toEqual([false]);
    expect(fx.count('capture_events', "kind = 'seen-again'")).toBe(1);
  });

  it('creates a separate item for a different version key', () => {
    const fx = start();
    const a = fx.capture.capture(watch({ text: 'one' }), caller).result.itemId;
    const b = fx.capture.capture(watch({ text: 'two', versionKey: VK2 }), caller).result.itemId;
    expect(b).not.toBe(a);
    expect(fx.count('capture_versions')).toBe(2);
    expect(markdownOf(fx, a)).toContain('one');
  });

  it('creates a new item and remaps when the mapped item is in the trash', () => {
    const fx = start();
    const old = fx.capture.capture(watch({ text: 'old' }), caller).result.itemId;
    fx.items.trash(old, OWNER);
    const fresh = fx.capture.capture(watch({ text: 'new text' }), caller);
    expect(fresh.result.outcome).toBe('created');
    expect(fresh.result.itemId).not.toBe(old);
    expect(fx.rows('SELECT version_key, item_id FROM capture_versions')).toEqual([{ version_key: VK, item_id: fresh.result.itemId }]);
    expect(markdownOf(fx, old)).toContain('old');
    expect(versionedAudits(fx)).toEqual([]);
  });
});

describe('capture versions: a watched file', () => {
  it('keeps the earlier original as an attachment when the bytes differ, and does nothing for the same bytes', async () => {
    const fx = start();
    const v1 = bytes('version one');
    const v2 = bytes('version two, longer');
    const first = fx.capture.capture(watch({ files: [await fx.upload(v1, { name: 'report.txt' })] }), caller);
    expect(first.result.outcome).toBe('created');
    const id = first.result.itemId;
    fx.db.prepare('UPDATE items SET inbox_at = NULL, inbox_reason = NULL WHERE id = ?').run(id);
    fx.advance();
    const title = inboxOf(fx, id).title;

    const upload2 = await fx.upload(v2, { name: 'report.txt' });
    const second = fx.capture.capture(watch({ files: [upload2] }), caller);
    expect(second.result).toMatchObject({ itemId: id, outcome: 'seen-again', duplicate: false });
    expect(fx.count('items')).toBe(1);
    const attachments = fx.rows<{ blob_sha256: string; role: string; revision: number }>('SELECT blob_sha256, role, revision FROM attachments WHERE item_id = ? ORDER BY created_at, id', id);
    expect(attachments).toEqual([
      { blob_sha256: sha256Of(v1), role: 'attachment', revision: 2 },
      { blob_sha256: sha256Of(v2), role: 'original', revision: 1 },
    ]);
    expect(fx.count('attachments', "item_id = ? AND role = 'original'", id)).toBe(1);
    // both blobs stay referenced by an attachment of the item, and the demoted one has a feed row for its role change
    const demoted = fx.rows<{ id: string }>("SELECT id FROM attachments WHERE item_id = ? AND role = 'attachment'", id)[0]!.id;
    for (const sha of [sha256Of(v1), sha256Of(v2)]) expect(fx.count('blob_refs', "blob_sha256 = ? AND owner_kind = 'attachment'", sha)).toBe(1);
    expect(fx.rows<{ revision: number }>("SELECT revision FROM change_feed WHERE entity_kind = 'attachment' AND entity_id = ? ORDER BY seq", demoted).map((r) => r.revision)).toEqual([1, 2]);
    expect(inboxOf(fx, id).title).toBe(title);
    expect(inboxOf(fx, id).inbox_at).toBeNull();
    expect(versionedAudits(fx)).toEqual([{ itemId: id, channel: 'watch-folder', type: 'file', files: 1, textBytes: 0, changed: true }]);

    // the same bytes again: only the event, the receipt and the audit row
    const feed = fx.count('change_feed');
    const third = fx.capture.capture(watch({ files: [await fx.upload(v2, { name: 'report.txt' })] }), caller);
    expect(third.result).toMatchObject({ itemId: id, outcome: 'seen-again' });
    expect(fx.count('attachments', 'item_id = ?', id)).toBe(2);
    expect(fx.count('change_feed')).toBe(feed);
    expect(fx.count('capture_events', "item_id = ? AND kind = 'seen-again'", id)).toBe(2);
    expect(versionedAudits(fx).map((a) => a.changed)).toEqual([true, false]);
    expect(fx.outbox().filter((r) => r.event === 'savesphere.capture-duplicate')).toEqual([]);

    // a version after the same bytes keeps adding: three files, one original
    const v3 = bytes('version three');
    fx.capture.capture(watch({ files: [await fx.upload(v3, { name: 'report.txt' })] }), caller);
    expect(fx.count('attachments', 'item_id = ?', id)).toBe(3);
    expect(fx.count('attachments', "item_id = ? AND role = 'original'", id)).toBe(1);
    expect(fx.rows<{ blob_sha256: string }>("SELECT blob_sha256 FROM attachments WHERE item_id = ? AND role = 'original'", id)[0]!.blob_sha256).toBe(sha256Of(v3));
  });

  it('records the version without a new file when the item already holds the most files it may', async () => {
    const fx = start();
    const id = fx.capture.capture(watch({ files: [await fx.upload(bytes('one'), { name: 'a.txt' })] }), caller).result.itemId;
    fx.db.prepare("INSERT INTO blobs(sha256, size, created_at) VALUES(?, 1, ?)").run('c'.repeat(64), new Date(fx.now()).toISOString());
    for (let i = 0; i < 199; i += 1) {
      fx.db.prepare("INSERT INTO attachments(id, item_id, blob_sha256, name, media_type, size, role, revision, created_at) VALUES(?, ?, ?, 'x.txt', 'text/plain', 1, 'attachment', 1, ?)")
        .run(`filler-${i}`, id, 'c'.repeat(64), new Date(fx.now()).toISOString());
    }
    const outcome = fx.capture.capture(watch({ files: [await fx.upload(bytes('two'), { name: 'a.txt' })] }), caller);
    expect(outcome.result).toMatchObject({ itemId: id, outcome: 'seen-again' });
    expect(fx.count('attachments', 'item_id = ?', id)).toBe(200);
    expect(fx.count('attachments', "item_id = ? AND role = 'original'", id)).toBe(1);
    expect(versionedAudits(fx).map((a) => a.changed)).toEqual([false]);
  });

  it('creates a new item and remaps for a type flip (a note first, then a file under the same key)', async () => {
    const fx = start();
    const note = fx.capture.capture(watch({ text: 'a note' }), caller).result.itemId;
    const file = fx.capture.capture(watch({ files: [await fx.upload(bytes('now a file'), { name: 'f.bin' })] }), caller);
    expect(file.result.outcome).toBe('created');
    expect(file.result.itemId).not.toBe(note);
    expect(fx.rows('SELECT version_key, item_id FROM capture_versions')).toEqual([{ version_key: VK, item_id: file.result.itemId }]);
    expect(fx.rows('SELECT type FROM items WHERE id = ?', file.result.itemId)).toEqual([{ type: 'file' }]);
    // and back: a note again is a new note, not a version of the file
    const back = fx.capture.capture(watch({ text: 'a note again' }), caller);
    expect(back.result.outcome).toBe('created');
    expect(back.result.itemId).not.toBe(file.result.itemId);
    expect(versionedAudits(fx)).toEqual([]);
  });
});

describe('capture versions: what is never versioned', () => {
  it('ignores the key for a bookmark, a note with files and several files (normal flow, no mapping)', async () => {
    const fx = start();
    const a = await fx.upload(bytes('a'), { name: 'a.txt' });
    const b = await fx.upload(bytes('b'), { name: 'b.txt' });
    const bookmark = fx.capture.capture(watch({ url: 'https://versions.example.net/page' }), caller);
    const mixed = fx.capture.capture(watch({ text: 'text and a file', files: [a] }), caller);
    const several = fx.capture.capture(watch({ files: [a, b] }), caller);
    expect([bookmark, mixed, several].map((o) => o.result.outcome)).toEqual(['created', 'created', 'created']);
    expect(new Set([bookmark, mixed, several].map((o) => o.result.itemId)).size).toBe(3);
    expect(fx.count('capture_versions')).toBe(0);
    const again = fx.capture.capture(watch({ text: 'text and a file', files: [a] }), caller);
    expect(again.result.outcome).toBe('created');
    expect(versionedAudits(fx)).toEqual([]);
  });

  it('does not map an item an exact dedupe matched, and leaves captures WITHOUT a key to the exact-dedupe rules', async () => {
    const fx = start();
    const payload = bytes('shared bytes');
    const plain = fx.capture.capture({ idempotencyKey: nextKey(), channel: 'drop', files: [await fx.upload(payload, { name: 'p.txt' })] }, caller).result.itemId;
    const keyed = fx.capture.capture(watch({ files: [await fx.upload(payload, { name: 'q.txt' })] }), caller);
    expect(keyed.result).toMatchObject({ itemId: plain, outcome: 'seen-again' });
    expect(fx.count('capture_versions')).toBe(0);
    expect(fx.count('capture_events', "kind = 'seen-again'")).toBe(1);
    expect(fx.rows('SELECT inbox_reason FROM items WHERE id = ?', plain)).toEqual([{ inbox_reason: 'duplicate' }]);
    expect(fx.outbox().filter((r) => r.event === 'savesphere.capture-duplicate')).toHaveLength(1);
    expect(versionedAudits(fx)).toEqual([]);
    // no key: the same file again is the exact duplicate it always was
    const unkeyed = fx.capture.capture({ idempotencyKey: nextKey(), channel: 'watch-folder', files: [await fx.upload(payload, { name: 'r.txt' })] }, caller);
    expect(unkeyed.result).toMatchObject({ itemId: plain, outcome: 'seen-again' });
    expect(fx.count('items')).toBe(1);
  });
});

describe('capture versions: validation', () => {
  it('refuses a version key on any channel but watch-folder, and a malformed one', () => {
    const fx = start();
    for (const channel of ['quick', 'drop', 'ingest', 'imap', 'bookmarklet', 'share-android'] as const) {
      expect(refusal(() => fx.capture.capture({ idempotencyKey: nextKey(), channel, text: 'x', versionKey: VK }, caller)).code, channel).toBe('invalid');
    }
    for (const versionKey of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), `${'a'.repeat(63)}g`]) {
      expect(refusal(() => fx.capture.capture({ idempotencyKey: nextKey(), channel: 'watch-folder', text: 'x', versionKey }, caller)).code, versionKey).toBe('invalid');
    }
    expect(fx.count('items')).toBe(0);
    expect(fx.count('capture_versions')).toBe(0);
    expect(fx.count('capture_receipts')).toBe(0);
    // the refusal is audited with the closed reason only, never the key
    const refused = fx.outbox().filter((r) => r.event === 'savesphere.capture-refused');
    expect(refused.length).toBeGreaterThan(0);
    expect(JSON.stringify(refused)).not.toContain(VK);
  });
});

describe('capture versions: the vault is never touched (PD-138)', () => {
  it('writes no vault row for a version and the service imports nothing from the vault', async () => {
    const fx = start();
    fx.capture.capture(watch({ text: 'one' }), caller);
    fx.capture.capture(watch({ text: 'two' }), caller);
    fx.capture.capture(watch({ versionKey: VK2, files: [await fx.upload(bytes('f1'), { name: 'f.txt' })] }), caller);
    fx.capture.capture(watch({ versionKey: VK2, files: [await fx.upload(bytes('f2'), { name: 'f.txt' })] }), caller);
    for (const table of ['vault_header', 'vault_primary_wrap', 'vault_items', 'vault_revisions']) expect(fx.count(table), table).toBe(0);
    const source = readFileSync(new URL('./capture-service.ts', import.meta.url), 'utf8');
    const imports = source.split('\n').filter((line) => /^\s*(import|export)\b.*\bfrom\b/.test(line));
    expect(imports.filter((line) => /vault/i.test(line))).toEqual([]);
  });
});
