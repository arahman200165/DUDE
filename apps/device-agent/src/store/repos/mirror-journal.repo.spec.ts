import { afterEach, describe, expect, it } from 'vitest';
import type { MirrorJournalRecord } from '@dude/contracts';
import { allRows } from '@dude/sqlite-store';
import { cleanupTemp, openReady, tempDir } from '../../testing/test-utils.js';
import { forgetMirror, getMirrorCursor, lookupMirrorEntries, lookupMirrorPath, mirrorCounts, pageMirrorEntries, recordMirrorEntries, recordMirrorEntry, setMirrorCursor } from './mirror-journal.repo.js';

afterEach(cleanupTemp);
const SHA = 'd'.repeat(64);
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
    expect(mirrorCounts(d, 'dev', 'g')).toEqual({ byState: { written: 2, 'needs-attention': 0, recycled: 1, released: 0 }, lastWrittenAt: 3 });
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
