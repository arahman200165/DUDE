import { describe, expect, it } from 'vitest';
import {
  CONFLICT_COPY_REASON, DELETED_EDIT_REASON, GENERIC_REVIEW_REASON, failedOpView, reviewReason,
} from './savesphere-conflicts';
import { LIVE_REFRESH_DELAY_MS, planRefresh } from './savesphere-live-refresh';
import type { SaveSphereReplicaEvent } from './savesphere.port';

describe('review reasons (PD-159, PD-160)', () => {
  it('a conflict copy says it is the other version and links to the original', () => {
    const reason = reviewReason({ conflictOf: 'orig', deletedEdit: false });
    expect(reason).toMatchObject({ kind: 'conflict-copy', text: CONFLICT_COPY_REASON, link: { itemId: 'orig', label: 'Open the original' } });
    expect(reason.text).toBe('Edited on two devices — this is the copy of the other version.');
    expect(reason.hint).toContain('Nothing was lost');
  });

  it('an item edited while deleted elsewhere says it stayed in the trash with the edit, and has no link', () => {
    expect(reviewReason({ conflictOf: null, deletedEdit: true })).toMatchObject({ kind: 'deleted-edit', text: DELETED_EDIT_REASON, link: null });
    expect(DELETED_EDIT_REASON).toBe('Edited while deleted elsewhere — kept in trash with your edit.');
  });

  it('a conflict copy wins when both are set, and an unexplained flag is said plainly', () => {
    expect(reviewReason({ conflictOf: 'x', deletedEdit: true }).kind).toBe('conflict-copy');
    expect(reviewReason({ conflictOf: null, deletedEdit: false })).toMatchObject({ kind: 'other', text: GENERIC_REVIEW_REASON, link: null });
  });
});

describe('refused changes', () => {
  const op = (reason: string | null, type = 'item.update') => ({ opId: 'o', itemId: 'a', type, reason, createdAt: '2026-12-06T10:00:00.000Z' });

  it('shows the word failed with a fixed reason and advice', () => {
    expect(failedOpView(op('stale-revision'))).toMatchObject({ state: 'failed', label: 'Edit', reason: 'The item changed on the Hub first, so this edit was refused.', itemId: 'a', dismissLabel: 'Dismiss' });
    expect(failedOpView(op('not-found')).reason).toContain('no longer exists');
    expect(failedOpView(op('tag-exists')).reason).toContain('already exists');
  });

  it('never repeats an unknown reason code or free text', () => {
    const view = failedOpView(op('some-new-code <script>'));
    expect(view.reason).toBe('The Hub refused this change.');
    expect(JSON.stringify(view)).not.toContain('script');
    expect(failedOpView(op(null)).reason).toBe('The Hub refused this change.');
  });

  it('words each operation, and says a refused new note leaves the device when dismissed', () => {
    expect(failedOpView(op(null, 'item.create'))).toMatchObject({ label: 'New note', advice: expect.stringContaining('removes the unsent note') });
    expect(failedOpView(op(null, 'item.trash')).label).toBe('Move to the trash');
    expect(failedOpView(op(null, 'item.restore')).label).toBe('Restore from the trash');
    expect(failedOpView(op(null, 'tag.rename')).label).toBe('Change');
    expect(failedOpView(op(null)).advice).toContain('Hub’s version');
  });
});

const changed = (patch: Partial<Extract<SaveSphereReplicaEvent, { kind: 'changed' }>['change']> = {}): SaveSphereReplicaEvent => ({
  kind: 'changed', change: { source: 'sync', items: [], itemsTruncated: false, docs: [], state: false, outbox: false, blobs: false, ...patch },
});

describe('refresh plan', () => {
  it('asks for nothing when nothing changed', () => {
    expect(Object.values(planRefresh([], 'a')).some(Boolean)).toBe(false);
    expect(Object.values(planRefresh([changed()], 'a')).some(Boolean)).toBe(false);
  });

  it('a sync that touches items reloads the lists and search; the open item only when it is named', () => {
    expect(planRefresh([changed({ items: ['x'] })], 'a')).toMatchObject({ lists: true, search: true, openItem: false, relations: false });
    expect(planRefresh([changed({ items: ['a'] })], 'a')).toMatchObject({ lists: true, openItem: true, relations: true, attachments: true, saveState: true });
    expect(planRefresh([changed({ itemsTruncated: true })], 'a')).toMatchObject({ openItem: true });
    expect(planRefresh([changed({ docs: ['a'] })], 'a')).toMatchObject({ openItem: true, lists: false });
    expect(planRefresh([changed({ items: ['a'] })], null)).toMatchObject({ openItem: false });
  });

  it('this window\'s own writes refresh the lists and the chip but never re-read the open item', () => {
    expect(planRefresh([changed({ source: 'local', items: ['a'], state: true })], 'a')).toMatchObject({ lists: true, openItem: false, relations: false, search: false, saveState: true });
  });

  it('bytes, outbox and status changes ask for exactly their reloads', () => {
    expect(planRefresh([changed({ blobs: true })], 'a')).toMatchObject({ attachments: true, relations: false, lists: false });
    expect(planRefresh([changed({ blobs: true })], null).attachments).toBe(false);
    expect(planRefresh([changed({ source: 'local', outbox: true })], 'a')).toMatchObject({ failedOps: true, saveState: true });
    const status = { kind: 'status', status: {} } as unknown as SaveSphereReplicaEvent;
    expect(planRefresh([status], null)).toMatchObject({ failedOps: true, saveState: true, lists: false });
  });

  it('a burst folds into one plan', () => {
    const plan = planRefresh([changed({ items: ['x'] }), changed({ blobs: true }), changed({ outbox: true, source: 'local' })], 'a');
    expect(plan).toMatchObject({ lists: true, attachments: true, failedOps: true });
    expect(LIVE_REFRESH_DELAY_MS).toBeGreaterThan(0);
  });
});
