import { describe, expect, it } from 'vitest';
import { GIB, MIB, replicaPreview, replicaStatus } from './testing/replica-fixtures';
import {
  IDLE, canConfirm, describeReplica, formatBudget, parseBudgetGiB, reduceReplicaFlow, replicaBanner, statusFacts, summarizePreview, type ReplicaFlow, type ReplicaFlowEvent,
} from './savesphere-replica-settings';

const run = (events: readonly ReplicaFlowEvent[], from: ReplicaFlow = IDLE): ReplicaFlow => events.reduce(reduceReplicaFlow, from);
const NOW = Date.parse('2026-12-06T10:00:00.000Z');

describe('budget input', () => {
  it('parses GiB with decimals and a comma, inside the bounds', () => {
    expect(parseBudgetGiB('10')).toEqual({ ok: true, bytes: 10 * GIB });
    expect(parseBudgetGiB(' 0,5 ')).toEqual({ ok: true, bytes: 512 * MIB });
    expect(parseBudgetGiB('1024')).toEqual({ ok: true, bytes: 1024 * GIB });
  });

  it('refuses text, zero, negatives, and values outside the Hub bounds with a sentence', () => {
    for (const bad of ['', 'ten', '-1', '0', '1e3', '1 GiB', 'Infinity']) expect(parseBudgetGiB(bad)).toMatchObject({ ok: false });
    expect(parseBudgetGiB('0.1')).toEqual({ ok: false, message: 'The budget cannot be smaller than 256 MiB.' });
    expect(parseBudgetGiB('2000')).toEqual({ ok: false, message: 'The budget cannot be larger than 1 TiB.' });
    expect(parseBudgetGiB('5', { minBytes: 10 * GIB, maxBytes: 20 * GIB })).toEqual({ ok: false, message: 'The budget cannot be smaller than 10 GiB.' });
  });

  it('words a budget', () => {
    expect([formatBudget(10 * GIB), formatBudget(512 * MIB), formatBudget(1024 * GIB), formatBudget(1.5 * GIB)]).toEqual(['10 GiB', '512 MiB', '1 TiB', '1.5 GiB']);
  });
});

describe('first-sync preview summary', () => {
  it('says everything fits, and always that nothing downloaded and the vault is never copied', () => {
    const s = summarizePreview(replicaPreview());
    expect(s.fit).toBe('all');
    expect(s.fitSentence).toContain('Everything fits');
    expect(s.notes.join(' ')).toContain('Nothing has been downloaded');
    expect(s.notes.join(' ')).toContain('vault is never copied');
    expect(s.rows.map((r) => r.label)).toEqual(expect.arrayContaining(['Items', 'Note text', 'Attachments', 'Needed on this device', 'Storage budget']));
  });

  it('says how many attachments fit when only some do, and refuses to promise the rest', () => {
    const s = summarizePreview(replicaPreview({ allFits: false, attachmentsFitCount: 7, attachmentsFitBytes: GIB }));
    expect(s.fit).toBe('partial');
    expect(s.fitSentence).toContain('7 attachments');
    expect(s.fitSentence).toContain('of 20');
    expect(s.fitSentence).toContain('stay on the Hub');
  });

  it('blocks when the notes and metadata alone do not fit', () => {
    const s = summarizePreview(replicaPreview({ fits: false, allFits: false, overByBytes: 3 * MIB }));
    expect(s.fit).toBe('required-over');
    expect(s.fitSentence).toContain('3.0 MiB more than this budget');
  });
});

describe('the flow keeps every download behind the confirmation', () => {
  const preview = replicaPreview();

  it('enable only previews: no path from idle reaches starting without a ready preview and a confirm', () => {
    expect(run([{ type: 'confirm-clicked' }])).toEqual(IDLE);
    expect(run([{ type: 'enable-clicked' }, { type: 'confirm-clicked' }]).step).toBe('preparing');
    const ready = run([{ type: 'enable-clicked' }, { type: 'preview-ready', preview }]);
    expect(ready).toMatchObject({ step: 'preview', budgetBytes: 10 * GIB, refreshing: false });
    expect(canConfirm(ready)).toBe(true);
    expect(run([{ type: 'confirm-clicked' }], ready).step).toBe('starting');
    expect(run([{ type: 'confirm-clicked' }, { type: 'confirmed' }], ready)).toEqual(IDLE);
  });

  it('a budget edit makes the preview stale: confirm is refused until the preview is refreshed for that budget', () => {
    const ready = run([{ type: 'enable-clicked' }, { type: 'preview-ready', preview }]);
    const edited = run([{ type: 'budget-edited', budgetBytes: 2 * GIB }], ready);
    expect(canConfirm(edited)).toBe(false);
    expect(run([{ type: 'confirm-clicked' }], edited)).toBe(edited);
    const refreshing = run([{ type: 'refresh-clicked' }], edited);
    expect(canConfirm(refreshing)).toBe(false);
    const fresh = run([{ type: 'preview-ready', preview: replicaPreview({ budgetBytes: 2 * GIB }) }], refreshing);
    expect(canConfirm(fresh)).toBe(true);
    expect(fresh).toMatchObject({ budgetBytes: 2 * GIB, refreshing: false });
  });

  it('a preview whose required part does not fit can never be confirmed', () => {
    const tight = run([{ type: 'enable-clicked' }, { type: 'preview-ready', preview: replicaPreview({ fits: false, allFits: false, overByBytes: MIB }) }]);
    expect(canConfirm(tight)).toBe(false);
    expect(run([{ type: 'confirm-clicked' }], tight)).toBe(tight);
  });

  it('cancel and failures return to a safe step; a failed start goes back to the preview, not forward', () => {
    const ready = run([{ type: 'enable-clicked' }, { type: 'preview-ready', preview }]);
    expect(run([{ type: 'cancel' }], ready)).toEqual(IDLE);
    expect(run([{ type: 'confirm-clicked' }, { type: 'failed' }], ready)).toMatchObject({ step: 'preview', refreshing: false });
    expect(run([{ type: 'enable-clicked' }, { type: 'failed' }])).toEqual(IDLE);
    expect(run([{ type: 'cancel' }], run([{ type: 'confirm-clicked' }], ready)).step).toBe('starting');
  });

  it('deleting the local copy takes two steps, and unsent edits need a third that names them', () => {
    const ask = run([{ type: 'wipe-clicked', unsent: 0 }]);
    expect(ask).toEqual({ step: 'wipe-confirm', unsent: 0 });
    expect(run([{ type: 'wipe-confirmed' }])).toEqual(IDLE);
    expect(run([{ type: 'wipe-confirmed' }], ask)).toEqual({ step: 'wiping', discard: false, unsent: 0 });
    expect(run([{ type: 'wipe-confirmed' }, { type: 'wiped' }], ask)).toEqual(IDLE);
    expect(run([{ type: 'cancel' }], ask)).toEqual(IDLE);

    const kept = run([{ type: 'wipe-clicked', unsent: 3 }, { type: 'wipe-confirmed' }, { type: 'wipe-kept' }]);
    expect(kept).toEqual({ step: 'wipe-discard-confirm', unsent: 3 });
    expect(run([{ type: 'wipe-confirmed' }], kept)).toEqual({ step: 'wiping', discard: true, unsent: 3 });
    // a refused discard-delete cannot loop into another discard confirmation
    expect(run([{ type: 'wipe-kept' }], run([{ type: 'wipe-confirmed' }], kept)).step).toBe('wiping');
    expect(run([{ type: 'wipe-clicked', unsent: 1 }], run([{ type: 'enable-clicked' }])).step).toBe('preparing');
  });
});

describe('status wording', () => {
  it('describes each phase in fixed sentences', () => {
    expect(describeReplica(null).label).toBe('Checking');
    expect(describeReplica(replicaStatus({ phase: 'category-off', categoryEnabled: false, enabled: false, confirmed: false })).detail).toContain('local copy of 40.0 MiB');
    expect(describeReplica(replicaStatus({ phase: 'needs-confirm', confirmed: false })).detail).toContain('Nothing has been downloaded');
    expect(describeReplica(replicaStatus({ phase: 'offline' }))).toMatchObject({ tone: 'warn', detail: 'Offline — your edits are saved on this device and will upload when reconnected.' });
    expect(describeReplica(replicaStatus({ phase: 'blocked', blockedBy: 'revoked' })).detail).toContain('disconnected from the Hub');
    expect(describeReplica(replicaStatus({ phase: 'blocked', blockedBy: 'something-new' })).detail).not.toContain('something-new');
    expect(describeReplica(replicaStatus(), NOW).detail).toBe('Last synced 5 min ago.');
    const error = replicaStatus({ phase: 'error', lastRun: { startedAt: 'a', finishedAt: 'b', outcome: 'failed', stoppedIn: 'ops', error: { phase: 'ops', kind: 'x', message: 'A SECRET TITLE' }, retryAfterMs: 1, moreToDo: false, feedEntries: 0, opsSent: 0, docsPushed: 0, docsPulled: 0, blobsFetched: 0 } });
    expect(describeReplica(error).detail).toContain('while sending your edits');
    expect(describeReplica(error).detail).not.toContain('SECRET');
    expect(describeReplica(replicaStatus({ phase: 'unavailable' })).detail).toContain('has not been deleted');
  });

  it('lists pending uploads, conflicts, refused changes and usage', () => {
    const facts = statusFacts(replicaStatus({ save: { state: 'pending-upload', outstanding: 4, failed: 1, conflicts: 2 } }), NOW);
    const by = Object.fromEntries(facts.map((f) => [f.label, f.value]));
    expect(by['Waiting to upload']).toBe('4 changes');
    expect(by['Conflicts to review']).toBe('2');
    expect(by['Refused by the Hub']).toBe('1 change');
    expect(by['Storage used']).toBe('40.0 MiB of 10 GiB');
    expect(statusFacts(replicaStatus({ lastSyncedAt: null, usage: null, counts: null })).map((f) => f.label)).not.toContain('Storage used');
  });

  it('banners only the states that need words, offline as information not an error', () => {
    expect(replicaBanner(replicaStatus())).toBeNull();
    expect(replicaBanner(replicaStatus({ phase: 'syncing' }))).toBeNull();
    expect(replicaBanner(null)).toBeNull();
    expect(replicaBanner(replicaStatus({ phase: 'offline' }))).toEqual({ kind: 'info', text: expect.stringContaining('will upload when reconnected') });
    expect(replicaBanner(replicaStatus({ phase: 'error' }))?.kind).toBe('error');
    expect(replicaBanner(replicaStatus({ phase: 'blocked' }))?.kind).toBe('warning');
  });
});
