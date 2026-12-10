import { describe, expect, it } from 'vitest';
import type { SaveSphereReplicaPreview } from '@dude-devtools/contracts/hub';
import {
  ANDROID_DEFAULT_BUDGET_BYTES, GIB, IDLE, MIB, boundsOf, budgetText, canConfirm, canTurnOff, describeReplica, flowIsBusy, formatBudget, isReplicating, parseBudgetGiB, previewFitOf,
  reduceReplicaFlow, replicaActionError, statusFacts, summarizePreview, wipeWording, type ReplicaFlow, type ReplicaStatusInput,
} from './replica-settings';
import type { ReplicaSyncStatus } from './sync-engine';

const preview = (overrides: Partial<SaveSphereReplicaPreview> = {}): SaveSphereReplicaPreview => ({
  platform: 'android', budgetBytes: 2 * GIB, defaultBudgetBytes: 2 * GIB, minBudgetBytes: 256 * MIB, maxBudgetBytes: 1024 * GIB, vaultExcluded: true,
  counts: { items: 120, notes: 100, files: 20, trashedItems: 4, collections: 6, tags: 9, links: 30, attachments: 25 }, documentBytes: 3 * MIB, attachmentBytes: 800 * MIB,
  metadataBytesEstimate: MIB, requiredBytes: 4 * MIB, totalBytes: 804 * MIB, fits: true, allFits: true, overByBytes: 0, attachmentsFitCount: 25, attachmentsFitBytes: 800 * MIB, headSeq: 7, ...overrides,
});
const runStatus = (overrides: Partial<ReplicaSyncStatus>): ReplicaSyncStatus => ({
  startedAt: '', finishedAt: '', outcome: 'ok', stoppedIn: null, feed: { pages: 0, entries: 0, tombstones: 0, refusedVault: 0, cursor: 0, headSeq: 0 },
  ops: { sent: 0, applied: 0, duplicates: 0, conflicts: 0, rejected: 0, unanswered: 0 }, docs: { pushed: 0, pushFailed: 0, pulled: 0, snapshots: 0, skipped: 0, staleDerived: 0 },
  blobs: { fetched: 0, bytes: 0, failed: 0, skippedForBudget: 0, evicted: 0 }, usage: { databaseBytes: 0, blobBytes: 0, usedBytes: 0, budgetBytes: 2 * GIB, overBudget: false },
  error: null, retryAfterMs: null, moreToDo: false, ...overrides,
});
const input = (overrides: Partial<ReplicaStatusInput> = {}): ReplicaStatusInput => ({
  categoryOn: true, connected: true,
  state: { enabled: true, confirmed: true, confirmedAt: null, budgetBytes: 2 * GIB, feedSeq: 5, headSeq: 5, lastSyncedAt: '2026-12-06T10:00:00.000Z', lastError: null, failureCount: 0 },
  last: null, running: false, save: { state: 'saved-to-hub', outstanding: 0, failed: 0, conflicts: 0 }, usage: { databaseBytes: 1, blobBytes: 0, usedBytes: 1, budgetBytes: 2 * GIB, overBudget: false }, hasLocalCopy: true, ...overrides,
});
const NOW = Date.parse('2026-12-06T10:30:00.000Z');

describe('budget input', () => {
  it('parses GiB with decimals and a comma, and refuses text, zero and anything outside the Hub bounds', () => {
    expect(parseBudgetGiB('2')).toEqual({ ok: true, bytes: 2 * GIB });
    expect(parseBudgetGiB(' 0,5 ')).toEqual({ ok: true, bytes: GIB / 2 });
    expect(parseBudgetGiB('abc').ok).toBe(false);
    expect(parseBudgetGiB('0').ok).toBe(false);
    expect(parseBudgetGiB('-1').ok).toBe(false);
    expect(parseBudgetGiB('0.1')).toMatchObject({ ok: false, message: 'The budget cannot be smaller than 256 MiB.' });
    expect(parseBudgetGiB('2000')).toMatchObject({ ok: false, message: 'The budget cannot be larger than 1 TiB.' });
    expect(parseBudgetGiB('5', { minBytes: GIB, maxBytes: 4 * GIB })).toMatchObject({ ok: false });
    expect(boundsOf(null)).toEqual({ minBytes: 256 * MIB, maxBytes: 1024 * GIB });
    expect(boundsOf(preview({ minBudgetBytes: GIB, maxBudgetBytes: 3 * GIB }))).toEqual({ minBytes: GIB, maxBytes: 3 * GIB });
    expect(formatBudget(ANDROID_DEFAULT_BUDGET_BYTES)).toBe('2 GiB');
    expect(formatBudget(512 * MIB)).toBe('512 MiB');
    expect(budgetText(GIB / 2)).toBe('0.5');
  });
});

describe('first-sync preview wording', () => {
  it('always says nothing is downloaded until confirmation, the vault is never copied and Android is foreground only', () => {
    const { notes } = summarizePreview(preview());
    expect(notes.join(' ')).toMatch(/Nothing has been downloaded yet/);
    expect(notes.join(' ')).toMatch(/vault is never copied/);
    expect(notes.join(' ')).toMatch(/only while DUDE-DevTools is open on screen/);
  });
  it('words all, partial and required-over fits without promising more than the preview says', () => {
    expect(previewFitOf(preview())).toBe('all');
    expect(summarizePreview(preview()).fitSentence).toMatch(/^Everything fits/);
    const partial = preview({ allFits: false, attachmentsFitCount: 3, attachmentsFitBytes: 100 * MIB });
    expect(previewFitOf(partial)).toBe('partial');
    expect(summarizePreview(partial).fitSentence).toMatch(/3 attachments \(100\.0 MiB\) of 25 fit what is left/);
    const over = preview({ fits: false, allFits: false, overByBytes: 5 * MIB });
    expect(previewFitOf(over)).toBe('required-over');
    expect(summarizePreview(over).fitSentence).toMatch(/Raise the budget to continue; nothing can be copied/);
    expect(summarizePreview(preview()).rows.map(r => r.label)).toContain('Needed on this device');
  });
});

describe('status wording', () => {
  it('reads off, setup unfinished, syncing, paused, offline, problem and up to date from the rows and the last run', () => {
    expect(describeReplica(input({ connected: false }), NOW)).toMatchObject({ tone: 'off', label: 'Off' });
    expect(describeReplica(input({ categoryOn: false, state: { ...input().state, enabled: false, confirmed: false } }), NOW)).toMatchObject({ label: 'Off' });
    expect(describeReplica(input({ state: { ...input().state, confirmed: false } }), NOW)).toMatchObject({ label: 'Setup not finished' });
    expect(describeReplica(input({ running: true }), NOW)).toMatchObject({ label: 'Syncing' });
    expect(describeReplica(input({ last: runStatus({ outcome: 'blocked', error: { phase: 'feed', kind: 'consent', message: 'x' } }) }), NOW)).toMatchObject({ label: 'Paused' });
    expect(describeReplica(input({ last: runStatus({ outcome: 'failed', error: { phase: 'feed', kind: 'unavailable', message: 'x' } }) }), NOW)).toMatchObject({ label: 'Offline' });
    expect(describeReplica(input({ last: runStatus({ outcome: 'failed', error: { phase: 'blobs', kind: 'hub', message: 'secret detail' } }) }), NOW))
      .toMatchObject({ label: 'Problem', detail: expect.stringContaining('while downloading attachments') });
    expect(describeReplica(input(), NOW)).toEqual({ tone: 'ok', label: 'Up to date', detail: 'Last synced 30 min ago.' });
  });
  it('never repeats what the engine or the Hub wrote', () => {
    const headline = describeReplica(input({ last: runStatus({ outcome: 'failed', error: { phase: 'ops', kind: 'hub', message: 'leaked-token-abc' } }) }), NOW);
    expect(headline.detail).not.toMatch(/leaked/);
  });
  it('lists facts and offers the switches only when they mean something', () => {
    const facts = statusFacts(input({ save: { state: 'failed', outstanding: 3, failed: 1, conflicts: 2 } }), NOW);
    expect(facts.find(f => f.label === 'Waiting to upload')?.value).toBe('3 changes');
    expect(facts.find(f => f.label === 'Conflicts to review')?.value).toBe('2');
    expect(facts.find(f => f.label === 'Refused by the Hub')?.value).toBe('1 change');
    expect(facts.find(f => f.label === 'Storage used')?.value).toBe('1 B of 2 GiB');
    expect(isReplicating(input())).toBe(true);
    expect(isReplicating(input({ categoryOn: false }))).toBe(false);
    expect(canTurnOff(input())).toBe(true);
    expect(canTurnOff(input({ connected: false }))).toBe(false);
  });
});

describe('the confirmation boundary: nothing downloads until the owner confirms a current, fitting preview', () => {
  const step = (flow: ReplicaFlow, ...events: Parameters<typeof reduceReplicaFlow>[1][]): ReplicaFlow => events.reduce(reduceReplicaFlow, flow);
  it('enable never confirms: it only prepares, then shows the preview, and confirm needs a preview that matches the budget in the box', () => {
    let flow = step(IDLE, { type: 'enable-clicked' });
    expect(flow).toEqual({ step: 'preparing' });
    expect(step(flow, { type: 'confirm-clicked' })).toEqual(flow);
    flow = step(flow, { type: 'preview-ready', preview: preview() });
    expect(flow).toMatchObject({ step: 'preview', budgetBytes: 2 * GIB, refreshing: false });
    expect(canConfirm(flow)).toBe(true);
    flow = step(flow, { type: 'budget-edited', budgetBytes: GIB });
    expect(canConfirm(flow)).toBe(false);
    expect(step(flow, { type: 'confirm-clicked' })).toBe(flow);
    flow = step(flow, { type: 'refresh-clicked' });
    expect(flowIsBusy(flow)).toBe(true);
    expect(canConfirm(flow)).toBe(false);
    flow = step(flow, { type: 'preview-ready', preview: preview({ budgetBytes: GIB }) });
    expect(canConfirm(flow)).toBe(true);
    flow = step(flow, { type: 'confirm-clicked' });
    expect(flow).toMatchObject({ step: 'starting', budgetBytes: GIB });
    expect(step(flow, { type: 'confirmed' })).toEqual(IDLE);
  });
  it('a preview that does not fit can never be confirmed, a failure returns to a safe step, and cancel is refused while busy', () => {
    const over = step(IDLE, { type: 'enable-clicked' }, { type: 'preview-ready', preview: preview({ fits: false, allFits: false, overByBytes: 1 }) });
    expect(canConfirm(over)).toBe(false);
    expect(step(over, { type: 'confirm-clicked' })).toBe(over);
    const ready = step(IDLE, { type: 'enable-clicked' }, { type: 'preview-ready', preview: preview() }, { type: 'confirm-clicked' });
    expect(step(ready, { type: 'cancel' })).toBe(ready);
    expect(step(ready, { type: 'failed' })).toMatchObject({ step: 'preview', refreshing: false });
    expect(step(IDLE, { type: 'enable-clicked' }, { type: 'failed' })).toEqual(IDLE);
    expect(step(step(IDLE, { type: 'enable-clicked' }, { type: 'preview-ready', preview: preview() }), { type: 'cancel' })).toEqual(IDLE);
    expect(step(IDLE, { type: 'confirmed' })).toEqual(IDLE);
    expect(step(IDLE, { type: 'preview-ready', preview: preview() })).toEqual(IDLE);
  });
  it('deleting the local copy takes two steps, and a third that names the unsent edits before they are discarded', () => {
    let flow = step(IDLE, { type: 'wipe-clicked', unsent: 2 });
    expect(flow).toEqual({ step: 'wipe-confirm', unsent: 2 });
    expect(step(flow, { type: 'wiped' })).toBe(flow);
    expect(step(flow, { type: 'cancel' })).toEqual(IDLE);
    flow = step(flow, { type: 'wipe-confirmed' });
    expect(flow).toEqual({ step: 'wiping', discard: false, unsent: 2 });
    expect(step(flow, { type: 'cancel' })).toBe(flow);
    flow = step(flow, { type: 'wipe-kept' });
    expect(flow).toEqual({ step: 'wipe-discard-confirm', unsent: 2 });
    expect(wipeWording(flow as Extract<ReplicaFlow, { step: 'wipe-discard-confirm' }>).body).toMatch(/2 changes on this device have not reached the Hub/);
    expect(step(flow, { type: 'cancel' })).toEqual(IDLE);
    flow = step(flow, { type: 'wipe-confirmed' });
    expect(flow).toEqual({ step: 'wiping', discard: true, unsent: 2 });
    expect(step(flow, { type: 'wipe-kept' })).toBe(flow);
    expect(step(flow, { type: 'wiped' })).toEqual(IDLE);
    expect(step(flow, { type: 'failed' })).toEqual(IDLE);
    expect(wipeWording({ step: 'wipe-confirm', unsent: 0 }).body).toMatch(/Nothing is deleted from your Hub/);
  });
});

describe('failure wording', () => {
  it('turns each failure into a fixed sentence that never repeats the raw message', () => {
    expect(replicaActionError({ name: 'ReplicaError', code: 'pending-changes', message: 'raw' })).toMatch(/not reached the Hub/);
    expect(replicaActionError({ status: 403, reason: 'category-disabled', message: 'token ddt_x' })).toMatch(/has not heard/);
    expect(replicaActionError({ status: 403, reason: 'replica-not-confirmed' })).toMatch(/setup is not finished/);
    expect(replicaActionError({ code: 'not-enrolled' })).toBe('Connect this device to your Hub first.');
    expect(replicaActionError({ code: 'pin-mismatch' })).toMatch(/needs attention/);
    expect(replicaActionError({ status: 429 })).toMatch(/busy/);
    expect(replicaActionError({ status: 400, message: 'budget 9' })).toMatch(/did not accept/);
    expect(replicaActionError(new Error('ECONNRESET https://hub.example'))).toMatch(/could not be reached/);
    expect(replicaActionError(new Error('ECONNRESET https://hub.example'))).not.toMatch(/example/);
    expect(replicaActionError(undefined)).toMatch(/could not be reached/);
  });
});
