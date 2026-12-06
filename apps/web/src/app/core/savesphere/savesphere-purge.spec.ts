import { describe, expect, it } from 'vitest';
import {
  BACKUP_SENTENCE, PURGE_TOKEN_TTL_MS, acknowledgementLabel, confirmButtonLabel, describeResult, describeTrashSummary, previewIsFresh, previewNotes, previewRows, previewTitle,
  selectionIds, trashNote,
} from './savesphere-purge';
import { purgePreview, purgeResponse, trashSummary } from './testing/fake-savesphere-port';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const trashed = (daysAgo: number, purgeEligible = false) => ({ trashedAt: new Date(NOW - daysAgo * DAY - 1000).toISOString(), purgeEligible });

describe('trashNote', () => {
  it('is null for a live item', () => {
    expect(trashNote({ trashedAt: null, purgeEligible: false }, NOW)).toBeNull();
  });

  it('counts the days left of the retention and words the last day', () => {
    expect(trashNote(trashed(0), NOW)).toMatchObject({ eligible: false, daysLeft: 30, text: '30 days left in the trash' });
    expect(trashNote(trashed(18), NOW)).toMatchObject({ daysLeft: 12, text: '12 days left in the trash' });
    expect(trashNote(trashed(29), NOW)).toMatchObject({ daysLeft: 1, text: '1 day left in the trash' });
    expect(trashNote(trashed(45), NOW)).toMatchObject({ eligible: false, daysLeft: 0, text: expect.stringContaining('next daily check') });
  });

  it('follows the Hub flag, not the clock, for eligibility, and the Hub retention for the count', () => {
    expect(trashNote(trashed(2, true), NOW)).toEqual({ eligible: true, daysLeft: 0, text: 'Purge eligible' });
    expect(trashNote(trashed(2), NOW, 7)).toMatchObject({ daysLeft: 5 });
    expect(trashNote({ trashedAt: 'not a date', purgeEligible: false }, NOW)).toMatchObject({ daysLeft: 30 });
  });
});

describe('describeTrashSummary', () => {
  it('says what the trash holds and what the daily job marked', () => {
    expect(describeTrashSummary(trashSummary({ trashed: 0, purgeEligible: 0 }))).toBe('The trash is empty.');
    expect(describeTrashSummary(trashSummary({ trashed: 1, purgeEligible: 0 }))).toBe('1 item is in the trash; none is past the 30-day limit yet.');
    expect(describeTrashSummary(trashSummary({ trashed: 1200, purgeEligible: 1 }))).toBe('1,200 items are in the trash; 1 is past the 30-day limit and can be purged.');
    expect(describeTrashSummary(trashSummary({ trashed: 5, purgeEligible: 3, retentionDays: 14 }))).toContain('3 are past the 14-day limit');
  });
});

describe('the preview', () => {
  const summary = purgePreview().summary;

  it('lists every count the Hub reports in a fixed order, with sizes in words', () => {
    expect(previewRows(summary).map((row) => [row.label, row.value])).toEqual([
      ['Items deleted', '2'],
      ['Attachments deleted (including removed ones)', '3'],
      ['Stored document and history', '4.0 KiB'],
      ['Files freed from the Hub disk', '2 (1.0 MiB)'],
      ['Links removed with them', '4'],
      ['Wikilinks in other notes left unresolved', '1'],
    ]);
  });

  it('adds a note for a truncated pass and for demoted links only when they apply', () => {
    expect(previewNotes(purgePreview({ linksDemoted: 0 }).summary)).toEqual([]);
    expect(previewNotes(purgePreview({ truncated: true, items: 500, eligibleTotal: 1200 }).summary)[0]).toContain('oldest 500 of 1,200');
    expect(previewNotes(summary)[0]).toContain('no longer open anything');
  });

  it('words the title, the acknowledgement and the button from the item count', () => {
    expect(previewTitle(summary)).toBe('Purge items past the trash limit');
    expect(previewTitle(purgePreview({ mode: 'items', items: 1 }).summary)).toBe('Delete this item permanently');
    expect(previewTitle(purgePreview({ mode: 'items', items: 3 }).summary)).toBe('Delete these items permanently');
    expect(acknowledgementLabel(1)).toContain('1 item will be deleted permanently');
    expect(acknowledgementLabel(2)).toContain('backups keep them');
    expect(confirmButtonLabel(1500)).toBe('Delete 1,500 items permanently');
  });

  it('keeps the backup sentence a store of fact: backups keep purged data until retention expires', () => {
    expect(BACKUP_SENTENCE).toContain('Backups keep a purged item until they pass their own retention');
  });
});

describe('selection and freshness', () => {
  it('sends a list only for an explicit selection', () => {
    expect(selectionIds({ mode: 'eligible' })).toBeUndefined();
    expect(selectionIds({ mode: 'items', itemIds: ['a', 'b'] })).toEqual(['a', 'b']);
  });

  it('treats a preview as fresh for 60 seconds from its arrival', () => {
    expect(previewIsFresh(1000, 1000 + PURGE_TOKEN_TTL_MS - 1)).toBe(true);
    expect(previewIsFresh(1000, 1000 + PURGE_TOKEN_TTL_MS)).toBe(false);
  });
});

describe('describeResult', () => {
  it('reports counts only, the files removed and the backup caveat', () => {
    const text = describeResult(purgeResponse());
    expect(text).toContain('Deleted 2 items permanently with 3 attachments');
    expect(text).toContain('2 files (1.0 MiB) removed from the Hub disk');
    expect(text).toContain('1 link in other notes no longer opens anything');
    expect(text).toContain('Backups keep these items until their retention expires.');
  });

  it('mentions deferred files and says so when nothing was left to delete', () => {
    expect(describeResult(purgeResponse({ blobsDeleted: 0, bytesFreed: 0, blobsDeferred: 2, linksDemoted: 0 }))).toContain('no files were removed');
    expect(describeResult(purgeResponse({ blobsDeferred: 2 }))).toContain('2 files could not be removed right now');
    expect(describeResult(purgeResponse({ purged: 0 }))).toBe('Nothing was deleted: the items were already gone.');
  });
});
