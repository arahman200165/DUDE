import { afterEach, describe, expect, it } from 'vitest';
import { MIRROR_BASE_BODY_MAX_CHARS, MIRROR_JOURNAL_REASONS } from '@dude-devtools/contracts';
import type { MirrorJournalRecord } from '@dude-devtools/contracts';
import { allRows } from '@dude-devtools/sqlite-store';
import { cleanupTemp, openReady, tempDir } from '../../testing/test-utils.js';
import { attentionMirrorEntries, forgetMirror, getMirrorCursor, lookupMirrorEntries, lookupMirrorPath, lookupMirrorPaths, mirrorCounts, pageMirrorEntries, recordMirrorEntries, recordMirrorEntry, setMirrorCursor } from './mirror-journal.repo.js';

afterEach(cleanupTemp);
const SHA = 'd'.repeat(64);
const NO_REASONS = Object.fromEntries(MIRROR_JOURNAL_REASONS.map((r) => [r, 0]));
const db = () => openReady(tempDir()).db;
const entry = (n: number, over: Partial<MirrorJournalRecord> = {}): MirrorJournalRecord => ({
  itemId: `item-${String(n).padStart(4, '0')}`, path: `A/${n}.md`, textHash: SHA, frontMatterRaw: null, writtenAt: n, state: 'written', reason: null, conflictPath: null, conflictHash: null, ...over,
});

describe('mirror journal repository (Milestone 919)', () => {
  it('records a batch in one transaction, skipping a malformed entry and counting the valid ones', () => {
    const d = db();
    const n = recordMirrorEntries(d, 'dev', 'g', [entry(1), entry(2, { textHash: 'short' }), entry(3, { state: 'weird' as never }), entry(4, { writtenAt: -1 }), entry(5, { reason: 'nope' as never }), entry(6)]);
    expect(n).toBe(2);
    expect(lookupMirrorEntries(d, 'dev', 'g', [entry(1).itemId, entry(6).itemId]).map((e) => e.itemId)).toEqual([entry(1).itemId, entry(6).itemId]);
    expect(allRows(d.prepare('SELECT 1 FROM mirror_journal'))).toHaveLength(2);
  });

  it('refuses an empty device or grant id, an over-long path and an over-long front matter', () => {
    const d = db();
    expect(recordMirrorEntry(d, '', 'g', entry(1))).toBe(false);
    expect(recordMirrorEntry(d, 'dev', '', entry(1))).toBe(false);
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1, { path: 'a'.repeat(4097) }))).toBe(false);
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1, { frontMatterRaw: 'x'.repeat(65_537) }))).toBe(false);
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1, { frontMatterRaw: 'x'.repeat(65_536), conflictPath: 'A/c.md', conflictHash: SHA }))).toBe(true);
  });

  it('prefers the exact-case path when several differ only by case', () => {
    const d = db();
    recordMirrorEntries(d, 'dev', 'g', [entry(1, { path: 'a/Note.md' }), entry(2, { path: 'A/NOTE.md' })]);
    expect(lookupMirrorPath(d, 'dev', 'g', 'A/NOTE.md')?.itemId).toBe(entry(2).itemId);
    expect(lookupMirrorPath(d, 'dev', 'g', 'a/note.md')?.itemId).toBe(entry(1).itemId);
  });

  it('pages in item-id order, clamps the limit and counts per state', () => {
    const d = db();
    recordMirrorEntries(d, 'dev', 'g', [entry(2), entry(1), entry(3, { state: 'recycled' })]);
    expect(pageMirrorEntries(d, 'dev', 'g', null, 0).entries.map((e) => e.itemId)).toEqual([entry(1).itemId]);
    expect(pageMirrorEntries(d, 'dev', 'g', entry(1).itemId, 10)).toMatchObject({ next: null });
    expect(mirrorCounts(d, 'dev', 'g')).toEqual({ byState: { written: 2, 'needs-attention': 0, recycled: 1, released: 0, gone: 0 }, byReason: NO_REASONS, lastWrittenAt: 3 });
  });

  it('keeps the stored base body when a write leaves it undefined, sets it with a string and clears it with null', () => {
    const d = db();
    const base = (): unknown => lookupMirrorEntries(d, 'dev', 'g', [entry(1).itemId], true)[0]?.baseBody;
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1))).toBe(true);
    expect(base()).toBeNull();
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1, { baseBody: 'the base' }))).toBe(true);
    expect(base()).toBe('the base');
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1, { textHash: 'e'.repeat(64), writtenAt: 9 }))).toBe(true);
    expect(base()).toBe('the base');
    expect(lookupMirrorEntries(d, 'dev', 'g', [entry(1).itemId])[0]?.textHash).toBe('e'.repeat(64));
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1, { baseBody: null }))).toBe(true);
    expect(base()).toBeNull();
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1, { baseBody: '' }))).toBe(true);
    expect(base()).toBe('');
  });

  it('validates the base body length and never returns it from page or a plain lookup', () => {
    const d = db();
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1, { baseBody: 'x'.repeat(MIRROR_BASE_BODY_MAX_CHARS + 1) }))).toBe(false);
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1, { baseBody: 5 as never }))).toBe(false);
    expect(recordMirrorEntry(d, 'dev', 'g', entry(1, { baseBody: 'x'.repeat(MIRROR_BASE_BODY_MAX_CHARS) }))).toBe(true);
    recordMirrorEntry(d, 'dev', 'g', entry(2, { baseBody: 'b' }));
    expect(pageMirrorEntries(d, 'dev', 'g', null, 10).entries.every((e) => !('baseBody' in e))).toBe(true);
    expect(lookupMirrorEntries(d, 'dev', 'g', [entry(2).itemId]).every((e) => !('baseBody' in e))).toBe(true);
    expect(lookupMirrorEntries(d, 'dev', 'g', [entry(2).itemId], true)[0]).toMatchObject({ baseBody: 'b' });
    expect(lookupMirrorPath(d, 'dev', 'g', entry(2).path)).toMatchObject({ baseBody: 'b' });
  });

  it('looks up many paths case-insensitively with their bases, once per row, capped at 200', () => {
    const d = db();
    recordMirrorEntries(d, 'dev', 'g', [entry(1, { path: 'a/Note.md', baseBody: 'one' }), entry(2, { path: 'A/NOTE.md', baseBody: 'two' }), entry(3, { path: 'b/Other.md' })]);
    recordMirrorEntries(d, 'dev', 'h', [entry(4, { path: 'a/Note.md' })]);
    const rows = lookupMirrorPaths(d, 'dev', 'g', ['a/note.md', 'A/NOTE.md', 'B/OTHER.md', 'missing.md', 'a/Note.md']);
    expect(rows.map((r) => [r.itemId, r.baseBody])).toEqual([[entry(1).itemId, 'one'], [entry(2).itemId, 'two'], [entry(3).itemId, null]]);
    expect(lookupMirrorPaths(d, 'other', 'g', ['a/note.md'])).toEqual([]);
    const many = Array.from({ length: 205 }, (_, i) => `p/${i}.md`);
    recordMirrorEntries(d, 'dev', 'g', many.map((path, i) => entry(100 + i, { path })));
    expect(lookupMirrorPaths(d, 'dev', 'g', many)).toHaveLength(200);
  });

  it('lists needs-attention rows newest first with a total, and counts them per reason without paths or hashes', () => {
    const d = db();
    recordMirrorEntries(d, 'dev', 'g', [
      entry(1, { state: 'needs-attention', reason: 'conflict', writtenAt: 10, conflictPath: 'A/1 (conflict).md', conflictHash: SHA }), entry(2, { state: 'needs-attention', reason: 'conflict', writtenAt: 30 }),
      entry(3, { state: 'needs-attention', reason: 'too-large', writtenAt: 30 }), entry(4, { state: 'needs-attention', reason: 'front-matter-refused', writtenAt: 20 }), entry(5), entry(6, { state: 'gone' }),
    ]);
    const all = attentionMirrorEntries(d, 'dev', 'g', 200);
    expect(all.total).toBe(4);
    expect(all.entries.map((e) => e.itemId)).toEqual([entry(2).itemId, entry(3).itemId, entry(4).itemId, entry(1).itemId]);
    expect(all.entries[3]).toEqual({ itemId: entry(1).itemId, path: 'A/1.md', reason: 'conflict', conflictPath: 'A/1 (conflict).md', writtenAt: 10 });
    expect(attentionMirrorEntries(d, 'dev', 'g', 2)).toMatchObject({ total: 4, entries: [{ itemId: entry(2).itemId }, { itemId: entry(3).itemId }] });
    expect(attentionMirrorEntries(d, 'dev', 'other', 5)).toEqual({ entries: [], total: 0 });
    const counts = mirrorCounts(d, 'dev', 'g');
    expect(counts).toEqual({ byState: { written: 1, 'needs-attention': 4, recycled: 0, released: 0, gone: 1 }, byReason: { ...NO_REASONS, conflict: 2, 'too-large': 1, 'front-matter-refused': 1 }, lastWrittenAt: 30 });
    expect(JSON.stringify(counts)).not.toContain('A/');
  });

  it('forget-all removes the cursor of that grant only', () => {
    const d = db();
    setMirrorCursor(d, 'dev', 'g', 'item-0001', false, 10.9);
    setMirrorCursor(d, 'dev', 'h', 'item-0002', true, 11);
    recordMirrorEntries(d, 'dev', 'g', [entry(1)]);
    expect(forgetMirror(d, 'dev', 'g')).toBe(1);
    expect(getMirrorCursor(d, 'dev', 'g')).toEqual({ cursor: null, done: false });
    expect(getMirrorCursor(d, 'dev', 'h')).toEqual({ cursor: 'item-0002', done: true });
  });
});
