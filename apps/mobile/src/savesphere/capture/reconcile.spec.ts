import { describe, expect, it } from 'vitest';
import { createUuidv7Generator } from '@dude-devtools/savesphere/ids';
import { CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS } from '@dude-devtools/savesphere/capture-queue';
import { createFakeCaptureFs } from './capture-fs.testing';
import { describeCapture, describeQueue, failureMessage, planReconcile, reconcileCaptureQueue, summarizeQueue } from './reconcile';
import { createCaptureQueueStore } from './store';

function setup() {
  let clock = Date.parse('2026-12-08T10:00:00Z');
  const fs = createFakeCaptureFs();
  let counter = 0;
  const gen = createUuidv7Generator(() => clock, () => Uint8Array.from({ length: 10 }, (_, i) => (counter + i * 3) & 0xff));
  const store = createCaptureQueueStore({ fs, now: () => clock, newKey: () => { counter += 1; return gen(); } });
  return { fs, store, now: () => clock, advance: (ms: number) => { clock += ms; } };
}

describe('the rows of Waiting to upload', () => {
  it('describes a capture with the PD-164 label, a one-line preview and its upload progress', async () => {
    const { fs, store } = setup();
    fs.addSource('u1', 10);
    fs.addSource('u2', 20);
    const capture = await store.create({ text: '  a long\n thought   about things ', files: [{ sourceUri: 'u1', name: 'a.txt', mime: 'text/plain' }, { sourceUri: 'u2', name: 'b.txt', mime: 'text/plain' }] });
    await store.recordUpload(capture.key, 'files/000-a.txt', { uploadId: 'up1', done: true, blobRef: 'upload:up1' });
    await store.setStatus(capture.key, { state: 'pending-upload', attempts: 2, nextAttemptAt: 777, failure: null });
    const view = describeCapture((await store.get(capture.key))!);
    expect(view).toMatchObject({ state: 'pending-upload', label: 'pending upload', preview: 'a long thought about things', fileCount: 2, filesUploaded: 1, totalBytes: 30, attempts: 2, nextAttemptAt: 777, failureMessage: null, canRetry: false, canDiscard: true });
  });

  it('previews a title, then a URL, then the first file name, and caps the length', async () => {
    const { fs, store } = setup();
    fs.addSource('u1', 10);
    const a = await store.create({ title: 'Title', text: 'body' });
    const b = await store.create({ url: 'https://example.com/page' });
    const c = await store.create({ files: [{ sourceUri: 'u1', name: 'scan.pdf', mime: 'application/pdf' }] });
    const d = await store.create({ text: 'x'.repeat(500) });
    const previews = await Promise.all([a, b, c, d].map(async (capture) => describeCapture((await store.get(capture.key))!).preview));
    expect(previews.slice(0, 3)).toEqual(['Title', 'https://example.com/page', 'scan.pdf']);
    expect(previews[3]).toHaveLength(80);
  });

  it('shows a failed capture with a fixed sentence, never an error text, and Retry only when its bytes are still there', async () => {
    const { store } = setup();
    const refused = await store.create({ text: 'one' });
    await store.markFailed(refused.key, { failure: 'refused', status: 422, at: 1 }, { state: 'failed', attempts: 1, nextAttemptAt: null, failure: 'refused' });
    const lost = await store.create({ text: 'two' });
    await store.markFailed(lost.key, { failure: 'refused', code: 'staged-file-missing', at: 1 }, { state: 'failed', attempts: 0, nextAttemptAt: null, failure: 'refused' });
    const big = await store.create({ text: 'three' });
    await store.markFailed(big.key, { failure: 'too-large', status: 413, at: 1 }, { state: 'failed', attempts: 1, nextAttemptAt: null, failure: 'too-large' });
    const views = await Promise.all([refused, lost, big].map(async (capture) => describeCapture((await store.get(capture.key))!)));
    expect(views.map((v) => [v.state, v.label, v.canRetry])).toEqual([['failed', 'failed', true], ['failed', 'failed', false], ['failed', 'failed', true]]);
    expect(views[0]!.failureMessage).toBe('The Hub refused this capture. Retry it, or discard it.');
    expect(views[1]!.failureMessage).toContain('no longer on this phone');
    expect(views[2]!.failureMessage).toContain('too large');
    expect(failureMessage('gave-up')).toContain('kept failing');
    expect(failureMessage(null)).toContain('refused');
  });

  it('lists an unreadable capture as failed with Discard only, oldest first', async () => {
    const { fs, store, advance } = setup();
    const first = await store.create({ text: 'one' });
    advance(10);
    fs.put('0198a1b2-0000-7000-8000-000000000003/envelope.json', '{ nope');
    const rows = describeQueue(await store.scan());
    expect(rows.map((r) => r.key)).toHaveLength(2);
    const unreadable = rows.find((r) => r.state === 'unreadable')!;
    expect(unreadable).toMatchObject({ label: 'failed', canRetry: false, canDiscard: true, preview: 'Unreadable capture' });
    expect(rows.find((r) => r.key === first.key)).toBeDefined();
  });

  it('counts what is waiting, failed ones and unreadable ones included, and finds the next wake', async () => {
    const { fs, store } = setup();
    const a = await store.create({ text: 'a' });
    const b = await store.create({ text: 'b' });
    const c = await store.create({ text: 'c' });
    await store.setStatus(b.key, { state: 'pending-upload', attempts: 1, nextAttemptAt: 500, failure: null });
    await store.setStatus(c.key, { state: 'pending-upload', attempts: 1, nextAttemptAt: 300, failure: null });
    const d = await store.create({ text: 'd' });
    await store.markFailed(d.key, { failure: 'refused', at: 1 }, { state: 'failed', attempts: 1, nextAttemptAt: null, failure: 'refused' });
    fs.put('0198a1b2-0000-7000-8000-000000000003/envelope.json', '{ nope');
    fs.put('0198a1b2-0000-7000-8000-000000000004/.partial', '');
    expect(summarizeQueue(await store.scan())).toEqual({ waiting: 5, locallySaved: 1, pendingUpload: 2, failed: 2, nextAttemptAt: 300 });
    expect(a.key).toBeTruthy();
  });
});

describe('the app-open reconciliation', () => {
  it('fails a capture whose staged file is gone or changed size, and leaves healthy ones and failed ones alone', async () => {
    const { fs, store, now } = setup();
    fs.addSource('u1', 10);
    fs.addSource('u2', 10);
    const healthy = await store.create({ files: [{ sourceUri: 'u1', name: 'a', mime: 'text/plain' }] });
    const missing = await store.create({ files: [{ sourceUri: 'u2', name: 'b', mime: 'text/plain' }] });
    const changed = await store.create({ files: [{ sourceUri: 'u2', name: 'c', mime: 'text/plain' }] });
    fs.files.delete(`${missing.key}/files/000-b`);
    fs.files.get(`${changed.key}/files/000-c`)!.size = 11;
    const already = await store.create({ text: 'x' });
    await store.markFailed(already.key, { failure: 'refused', at: 1 }, { state: 'failed', attempts: 2, nextAttemptAt: null, failure: 'refused' });
    const result = await reconcileCaptureQueue(store, now());
    expect(result.failedNow).toBe(2);
    const byKey = new Map(result.scan.captures.map((c) => [c.key, c]));
    expect(byKey.get(healthy.key)?.status.state).toBe('locally-saved');
    for (const key of [missing.key, changed.key]) {
      expect(byKey.get(key)?.status).toEqual({ state: 'failed', attempts: 0, nextAttemptAt: null, failure: 'refused' });
      expect(byKey.get(key)?.failed?.code).toBe('staged-file-missing');
    }
    expect(byKey.get(already.key)?.status.attempts).toBe(2);
    // Nothing was deleted: the owner decides.
    expect(fs.files.has(`${missing.key}/envelope.json`)).toBe(true);
    expect(result.entries.find((e) => e.key === missing.key)).toMatchObject({ canRetry: false, canDiscard: true });
  });

  it('fails a text that is over the limit (written by the share intake, which has no cap) as too large', async () => {
    const { fs, store, now } = setup();
    const key = '0198a1b2-0000-7000-8000-000000000020';
    fs.put(`${key}/envelope.json`, JSON.stringify({ version: 1, idempotencyKey: key, channel: 'share-android', clientAt: '2026-12-08T10:00:00.000Z', text: 'x'.repeat(300 * 1024), files: [] }));
    const result = await reconcileCaptureQueue(store, now());
    expect(result.scan.captures[0]?.status).toMatchObject({ state: 'failed', failure: 'too-large' });
    expect(result.entries[0]?.failureMessage).toContain('256 KiB');
    expect(result.entries[0]?.canRetry).toBe(false);
  });

  it('does not trust a next attempt that lies further ahead than the longest backoff', async () => {
    const { store, now } = setup();
    const far = await store.create({ text: 'a' });
    const near = await store.create({ text: 'b' });
    await store.setStatus(far.key, { state: 'pending-upload', attempts: 3, nextAttemptAt: now() + 7 * 24 * 3_600_000, failure: null });
    await store.setStatus(near.key, { state: 'pending-upload', attempts: 3, nextAttemptAt: now() + Math.max(...CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS), failure: null });
    const result = await reconcileCaptureQueue(store, now());
    expect(result.backoffCleared).toBe(1);
    const byKey = new Map(result.scan.captures.map((c) => [c.key, c.status]));
    expect(byKey.get(far.key)).toEqual({ state: 'pending-upload', attempts: 3, nextAttemptAt: null, failure: null });
    expect(byKey.get(near.key)?.nextAttemptAt).not.toBeNull();
  });

  it('sweeps dead copies and temporary files first, reports it, and is safe to run again', async () => {
    const { fs, store, now } = setup();
    const capture = await store.create({ text: 'a' });
    fs.put(`${capture.key}/state.json.tmp`, 'torn');
    const dead = '0198a1b2-0000-7000-8000-000000000030';
    fs.put(`${dead}/.partial`, '');
    const first = await reconcileCaptureQueue(store, now());
    expect(first.swept).toEqual({ partialsRemoved: 1, temporaryRemoved: 1 });
    expect(first.summary).toMatchObject({ waiting: 1 });
    const second = await reconcileCaptureQueue(store, now());
    expect(second.swept).toEqual({ partialsRemoved: 0, temporaryRemoved: 0 });
    expect(second.entries).toHaveLength(1);
  });

  it('plans nothing for an empty queue', () => {
    expect(planReconcile({ captures: [], unreadable: [], incomplete: [] }, new Map(), 0)).toEqual({ clearBackoff: [], fail: [] });
  });
});
