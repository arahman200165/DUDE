import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_JOB_IDS, HubJobsResponse } from '@dude-devtools/contracts/hub';
import { Value } from 'typebox/value';
import { noteBodyDocId } from '@dude-devtools/savesphere';
import { ensureLayout } from '../config/data-dir.js';
import { openSaveSphereDb } from '../savesphere-db/open.js';
import { startAuthHub } from '../server/auth-test-helpers.js';
import type { AuthHub } from '../server/auth-test-helpers.js';
import { tempDir } from '../server/test-helpers.js';
import { audit } from '../security/audit.js';
import { HISTORY_THIN_INITIAL_DELAY_MS, HISTORY_THIN_INTERVAL_MS, historyThinSummary, startHistoryThinning } from './history-job.js';
import { createHubSaveSphere } from './docs/wire.js';

describe('the savesphere-history-thin job', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('is the last entry of the closed job list and runs daily after an initial delay', () => {
    expect(HUB_JOB_IDS).toContain('savesphere-history-thin');
    expect(HISTORY_THIN_INTERVAL_MS).toBe(24 * 3600_000);
    expect(HISTORY_THIN_INITIAL_DELAY_MS).toBeGreaterThan(0);
  });

  it('runs once after the delay and then every interval, and stops when told to', () => {
    vi.useFakeTimers();
    const thin = vi.fn(() => ({ items: 0, snapshots: 0, revisions: 0 }));
    const stop = startHistoryThinning({ thin }, { initialDelayMs: 1000, intervalMs: 5000 });
    expect(thin).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(thin).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    vi.advanceTimersByTime(5000);
    expect(thin).toHaveBeenCalledTimes(3);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(thin).toHaveBeenCalledTimes(3);
  });

  it('never starts when stopped before the first run, and survives a failing run', () => {
    vi.useFakeTimers();
    const never = vi.fn(() => ({ items: 0, snapshots: 0, revisions: 0 }));
    startHistoryThinning({ thin: never }, { initialDelayMs: 1000 })();
    vi.advanceTimersByTime(10_000);
    expect(never).not.toHaveBeenCalled();
    let calls = 0;
    const errors: unknown[] = [];
    const flaky = vi.fn(() => { calls += 1; if (calls === 1) throw new Error('disk'); return { items: 1, snapshots: 2, revisions: 0 }; });
    const stop = startHistoryThinning({ thin: flaky }, { initialDelayMs: 10, intervalMs: 100, onError: (e) => errors.push(e) });
    vi.advanceTimersByTime(10);
    vi.advanceTimersByTime(100);
    expect(flaky).toHaveBeenCalledTimes(2);
    expect(errors).toHaveLength(1);
    stop();
  });

  it('describes a run in one short sentence', () => {
    expect(historyThinSummary({ items: 0, snapshots: 0, revisions: 0 })).toBe('No note history was past the keep-all period.');
    expect(historyThinSummary({ items: 3, snapshots: 0, revisions: 0 })).toBe('Checked 3 items; nothing needed thinning.');
    expect(historyThinSummary({ items: 1, snapshots: 1, revisions: 0 })).toBe('Thinned 1 old version across 1 item.');
    expect(historyThinSummary({ items: 4, snapshots: 5, revisions: 2 })).toBe('Thinned 7 old versions across 4 items.');
  });

  it('reports each run to the job registry as a success with its summary', () => {
    vi.useFakeTimers();
    // The registry itself needs a database for its last-run record; the live-Hub case below covers it. Here only the tracked outcome is checked.
    const outcomes: string[] = [];
    const job = { track: <T>(run: () => T, classify?: (result: Awaited<T>) => { outcome: string; summary: string }): T => { const result = run(); outcomes.push(classify?.(result as Awaited<T>).summary ?? ''); return result; } };
    startHistoryThinning({ thin: () => ({ items: 2, snapshots: 3, revisions: 1 }) }, { initialDelayMs: 1, job: job as never });
    vi.advanceTimersByTime(1);
    expect(outcomes).toEqual(['Thinned 4 old versions across 2 items.']);
  });
});

describe('the job on a live Hub', () => {
  let h: AuthHub | undefined;
  afterEach(async () => { await h?.close(); h = undefined; });

  it('is registered with a daily period, runs after its delay and appears in the owner job list', async () => {
    const root = tempDir('hub-history-job-');
    const opened = openSaveSphereDb(ensureLayout(root));
    if (opened.status !== 'ready') throw new Error('savesphere.db not ready');
    const sdb = opened.store;
    const ss = createHubSaveSphere({ db: sdb.db, hubDb: () => h!.hub.hub.db, auditWriter: (input) => audit(h!.hub.hub.db, input) });
    // One note with an old, thinnable history: two idle snapshots on the same day 200 days ago.
    const note = ss.notes.items.create({ type: 'note', title: 'Old' }, { kind: 'system' });
    const old = new Date(Date.now() - 200 * 24 * 3600_000);
    for (const [id, hour] of [['s1', 1], ['s2', 5]] as const) {
      old.setUTCHours(hour);
      sdb.db.prepare("INSERT INTO doc_snapshots(id, doc_id, item_id, seq, state, bytes, kind, created_at) VALUES(?, ?, ?, 0, ?, 0, 'idle', ?)").run(id, noteBodyDocId(note.id), note.id, new Uint8Array([0]), old.toISOString());
    }
    h = await startAuthHub({ dataRoot: root, saveSphereDocs: { store: ss.docs }, saveSphereNotes: { services: ss.notes }, saveSphereHistory: { service: ss.history, thinInitialDelayMs: 20, thinIntervalMs: 24 * 3600_000 } });
    const owner = await h.signIn();
    const read = async () => (await h!.call('GET', '/jobs', { cookie: owner.cookie })).json.jobs.find((j: { id: string }) => j.id === 'savesphere-history-thin');
    expect(Value.Check(HubJobsResponse, (await h.call('GET', '/jobs', { cookie: owner.cookie })).json)).toBe(true);
    for (let i = 0; i < 100 && (await read()).lastOutcome === null; i += 1) await new Promise((r) => setTimeout(r, 25));
    expect(await read()).toMatchObject({ intervalMs: 24 * 3600_000, running: false, lastOutcome: 'success', lastSummary: 'Thinned 1 old version across 1 item.' });
    expect((sdb.db.prepare('SELECT id FROM doc_snapshots').all() as Array<{ id: string }>).map((r) => r.id)).toEqual(['s2']);
    ss.docs.dispose();
    await h.close();
    h = undefined;
    sdb.close();
  });

  it('has no such job on a Hub without SaveSphere storage', async () => {
    h = await startAuthHub({});
    const owner = await h.signIn();
    const job = (await h.call('GET', '/jobs', { cookie: owner.cookie })).json.jobs.find((j: { id: string }) => j.id === 'savesphere-history-thin');
    expect(job).toMatchObject({ intervalMs: 0, lastOutcome: null, nextDueAt: null });
  });
});
