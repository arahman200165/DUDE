import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureDraft, CaptureReceipt } from './savesphere-capture';
import { CaptureQueueRunner, RUNNER_BUSY, type CaptureQueueRunnerDeps } from './savesphere-capture-queue-runner';
import { CaptureQueueStore, wipeSaveSphereCaptureDatabase } from './savesphere-capture-queue-store';

const KEY = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11';
const draft = (over: Partial<CaptureDraft> = {}): CaptureDraft => ({ idempotencyKey: KEY, channel: 'quick', clientAt: '2026-12-08T10:00:00.000Z', text: 'hello', ...over });
const file = (name: string, content = 'abc'): File => new File([content], name, { type: 'text/plain', lastModified: 1_700_000_000_000 });
const receipt = (key = KEY, duplicate = false): CaptureReceipt => ({ itemId: 'item-1', key, channel: 'quick', outcome: 'created', duplicate });
const hubError = (status: number, extra: Record<string, unknown> = {}) => Object.assign(new Error(`HTTP ${status}`), { name: 'HubApiError', status, ...extra });

let store: CaptureQueueStore;
let clock: number;
let online: boolean;

function make(port: Partial<CaptureQueueRunnerDeps['port']> = {}, extra: Partial<CaptureQueueRunnerDeps> = {}) {
  const uploadFile = vi.fn(async (f: File) => ({ uploadId: `up-${f.name}`, sha256: 'a'.repeat(64), size: f.size }));
  const capture = vi.fn(async (envelope: { idempotencyKey: string }) => receipt(envelope.idempotencyKey));
  const onSaved = vi.fn();
  const onChange = vi.fn();
  const fullPort = { uploadFile, capture, ...port } as CaptureQueueRunnerDeps['port'];
  const runner = new CaptureQueueRunner({ store, port: fullPort, now: () => clock, online: () => online, random: () => 0.5, onSaved, onChange, ...extra });
  return { runner, port: fullPort, uploadFile: fullPort.uploadFile as ReturnType<typeof vi.fn>, capture: fullPort.capture as ReturnType<typeof vi.fn>, onSaved, onChange };
}

const metaOf = async (key = KEY) => (await store.listMeta()).find((m) => m.key === key);

beforeEach(async () => {
  await wipeSaveSphereCaptureDatabase();
  clock = 1_700_000_000_000;
  online = true;
  store = new CaptureQueueStore({ now: () => clock });
});
afterEach(async () => {
  await store.wipe();
});

describe('CaptureQueueRunner: sending', () => {
  it('posts a text capture with its key, treats the 2xx as done and removes the entry', async () => {
    await store.put(draft({ url: 'https://example.com/a', title: 'T' }), [], null);
    const { runner, capture, onSaved } = make();
    const result = await runner.drain();
    expect(result).toMatchObject({ sent: 1, failed: 0, retrying: 0, paused: false, offline: false, busy: false, nextWakeAt: null });
    expect(capture).toHaveBeenCalledWith({ idempotencyKey: KEY, channel: 'quick', clientAt: '2026-12-08T10:00:00.000Z', title: 'T', text: 'hello', url: 'https://example.com/a' });
    expect(onSaved).toHaveBeenCalledWith(KEY, expect.objectContaining({ itemId: 'item-1' }));
    expect(await store.listMeta()).toEqual([]);
  });

  it('uploads the files first, in order, then posts the envelope with the upload ids', async () => {
    await store.put(draft({ text: undefined }), [file('a.txt', 'alpha'), file('b.txt', 'beta')], null);
    const order: string[] = [];
    const { runner, uploadFile, capture } = make({
      uploadFile: vi.fn(async (f: File) => { order.push(`upload:${f.name}:${await f.text()}`); return { uploadId: `up-${f.name}`, sha256: 'a'.repeat(64), size: f.size }; }),
      capture: vi.fn(async (e: { idempotencyKey: string }) => { order.push('capture'); return receipt(e.idempotencyKey); }),
    });
    void uploadFile; void capture;
    await runner.drain();
    expect(order).toEqual(['upload:a.txt:alpha', 'upload:b.txt:beta', 'capture']);
    expect(await store.listMeta()).toEqual([]);
  });

  it('counts a replay of the key (200, duplicate) as done', async () => {
    await store.put(draft(), [], null);
    const { runner } = make({ capture: vi.fn(async (e: { idempotencyKey: string }) => receipt(e.idempotencyKey, true)) });
    expect((await runner.drain()).sent).toBe(1);
    expect(await store.listMeta()).toEqual([]);
  });

  it('sends oldest first and goes on after a refusal of one entry', async () => {
    await store.put(draft({ idempotencyKey: 'key-a-0000001' }), [], null);
    clock += 10;
    await store.put(draft({ idempotencyKey: 'key-b-0000001' }), [], null);
    const seen: string[] = [];
    const { runner } = make({
      capture: vi.fn(async (e: { idempotencyKey: string }) => {
        seen.push(e.idempotencyKey);
        if (e.idempotencyKey === 'key-a-0000001') throw hubError(400, { message: 'bad' });
        return receipt(e.idempotencyKey);
      }),
    });
    const result = await runner.drain();
    expect(seen).toEqual(['key-a-0000001', 'key-b-0000001']);
    expect(result).toMatchObject({ sent: 1, failed: 1 });
    expect((await store.listMeta()).map((m) => [m.key, m.state, m.failure])).toEqual([['key-a-0000001', 'failed', 'refused']]);
  });
});

describe('CaptureQueueRunner: retries use the same key', () => {
  it('keeps the entry pending with a backoff after a network failure and sends the SAME key when the Hub is back', async () => {
    await store.put(draft(), [], null);
    let up = false;
    const { runner, capture, onSaved } = make({
      capture: vi.fn(async (e: { idempotencyKey: string }) => {
        if (!up) throw new TypeError('Failed to fetch');
        return receipt(e.idempotencyKey);
      }),
    });
    const first = await runner.drain();
    expect(first).toMatchObject({ sent: 0, retrying: 1, failed: 0, nextWakeAt: clock + 5_000 });
    expect(await metaOf()).toMatchObject({ state: 'pending-upload', attempts: 1, nextAttemptAt: clock + 5_000 });

    // Not due yet: nothing is tried.
    expect((await runner.drain()).sent).toBe(0);
    expect(capture).toHaveBeenCalledTimes(1);

    up = true;
    clock += 5_000;
    const second = await runner.drain();
    expect(second.sent).toBe(1);
    expect(capture.mock.calls.map((call) => call[0].idempotencyKey)).toEqual([KEY, KEY]);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('"Upload now" (force) ignores the backoff', async () => {
    await store.put(draft(), [], null);
    let up = false;
    const { runner } = make({ capture: vi.fn(async (e: { idempotencyKey: string }) => { if (!up) throw hubError(503); return receipt(e.idempotencyKey); }) });
    await runner.drain();
    up = true;
    expect((await runner.drain()).sent).toBe(0);
    expect((await runner.drain({ force: true })).sent).toBe(1);
  });

  it('stops the pass at the first unreachable answer (the cause is shared) and treats 5xx and 429 the same way', async () => {
    await store.put(draft({ idempotencyKey: 'key-a-0000001' }), [], null);
    clock += 10;
    await store.put(draft({ idempotencyKey: 'key-b-0000001' }), [], null);
    for (const status of [500, 502, 429]) {
      await store.setStatus('key-a-0000001', { state: 'locally-saved', attempts: 0, nextAttemptAt: null, failure: null });
      const { runner, capture } = make({ capture: vi.fn(async () => { throw hubError(status); }) });
      const result = await runner.drain();
      expect(capture, String(status)).toHaveBeenCalledTimes(1);
      expect(result.retrying, String(status)).toBe(1);
    }
  });

  it('keeps finished uploads and open sessions across attempts, and a reload (the progress is in the sealed payload)', async () => {
    await store.put(draft({ text: undefined }), [file('a.txt', 'alpha'), file('b.txt', 'beta')], null);
    let failCapture = true;
    let failSecond = true;
    const uploadFile = vi.fn(async (f: File, options?: { uploadId?: string; onSession?: (id: string) => void }) => {
      options?.onSession?.(`up-${f.name}`);
      if (f.name === 'b.txt' && failSecond) { failSecond = false; throw new TypeError('connection reset'); }
      return { uploadId: `up-${f.name}`, sha256: 'a'.repeat(64), size: f.size };
    });
    const capture = vi.fn(async (e: { idempotencyKey: string }) => {
      if (failCapture) { failCapture = false; throw hubError(503); }
      return receipt(e.idempotencyKey);
    });
    const first = make({ uploadFile, capture });
    await first.runner.drain();
    // a.txt finished, b.txt has an open session; both are in the payload.
    expect((await store.readPayload(KEY))?.uploads).toEqual([{ uploadId: 'up-a.txt', complete: true }, { uploadId: 'up-b.txt', complete: false }]);

    clock += 5_000;
    // A new runner (a reload) continues from the stored progress.
    const second = make({ uploadFile, capture });
    expect((await second.runner.drain()).sent).toBe(0); // the capture post fails once more
    clock += 30_000;
    expect((await second.runner.drain()).sent).toBe(1);
    const uploads = uploadFile.mock.calls.map(([f, o]) => [f.name, o?.uploadId ?? null]);
    // a.txt was uploaded once; b.txt is first fresh, then continues its session twice.
    expect(uploads).toEqual([['a.txt', null], ['b.txt', null], ['b.txt', 'up-b.txt']]);
    expect(capture.mock.calls.at(-1)![0]).toMatchObject({ idempotencyKey: KEY, files: ['up-a.txt', 'up-b.txt'] });
  });

  it('starts a file over when the Hub says its session is gone, and sends every file again when the capture says a finished upload is unknown', async () => {
    await store.put(draft({ text: undefined }), [file('a.txt')], null);
    const calls: Array<string | null> = [];
    let phase = 0;
    const { runner } = make({
      uploadFile: vi.fn(async (f: File, o?: { uploadId?: string }) => {
        calls.push(o?.uploadId ?? null);
        if (phase === 0) { phase = 1; throw Object.assign(new Error('gone'), { name: 'UploadAbandonedError' }); }
        return { uploadId: 'up-new', sha256: 'a'.repeat(64), size: f.size };
      }),
      capture: vi.fn(async (e: { idempotencyKey: string }) => { if (phase === 1) { phase = 2; throw hubError(404); } return receipt(e.idempotencyKey); }),
    });
    await store.savePayload(KEY, { ...(await store.readPayload(KEY))!, uploads: [{ uploadId: 'up-old', complete: false }] });
    await runner.drain();
    expect((await store.readPayload(KEY))?.uploads).toEqual([null]);
    clock += 5_000;
    await runner.drain(); // uploads, then the capture 404s: every finished upload is forgotten
    expect((await store.readPayload(KEY))?.uploads).toEqual([null]);
    clock += 30_000;
    expect((await runner.drain()).sent).toBe(1);
    expect(calls).toEqual(['up-old', null, null]);
  });
});

describe('CaptureQueueRunner: failures that do not pass', () => {
  it('a 413 makes the entry failed (too-large) and a 400 or 403 failed (refused); Retry is the only way back', async () => {
    for (const [status, failure] of [[413, 'too-large'], [400, 'refused'], [403, 'refused']] as const) {
      await store.wipe();
      await store.put(draft(), [], null);
      const { runner } = make({ capture: vi.fn(async () => { throw hubError(status); }) });
      expect(await runner.drain(), String(status)).toMatchObject({ failed: 1, sent: 0 });
      expect(await metaOf(), String(status)).toMatchObject({ state: 'failed', failure, nextAttemptAt: null });
      // A failed entry is not tried again by a plain pass or by "Upload now".
      expect((await runner.drain({ force: true })).failed).toBe(0);
    }
  });

  it('gives up after the attempt cap', async () => {
    await store.put(draft(), [], null);
    await store.setStatus(KEY, { state: 'pending-upload', attempts: 19, nextAttemptAt: null, failure: null });
    const { runner } = make({ capture: vi.fn(async () => { throw hubError(503); }) });
    await runner.drain();
    expect(await metaOf()).toMatchObject({ state: 'failed', failure: 'gave-up', attempts: 20 });
  });

  it('an entry that cannot be opened is failed, never retried forever', async () => {
    await store.put(draft(), [file('a.txt')], null);
    const { runner } = make({}, {});
    vi.spyOn(store, 'readFile').mockResolvedValue(null);
    expect((await runner.drain()).failed).toBe(1);
    expect(await metaOf()).toMatchObject({ state: 'failed', failure: 'refused' });
  });
});

describe('CaptureQueueRunner: signed out and offline', () => {
  it('a 401 pauses the pass, keeps every entry, counts nothing and goes back to locally saved', async () => {
    await store.put(draft({ idempotencyKey: 'key-a-0000001' }), [], null);
    clock += 10;
    await store.put(draft({ idempotencyKey: 'key-b-0000001' }), [], null);
    const { runner, capture } = make({ capture: vi.fn(async () => { throw hubError(401); }) });
    const result = await runner.drain();
    expect(result).toMatchObject({ paused: true, sent: 0, failed: 0, retrying: 0 });
    expect(capture).toHaveBeenCalledTimes(1);
    expect((await store.listMeta()).map((m) => [m.key, m.state, m.attempts, m.nextAttemptAt])).toEqual([['key-a-0000001', 'locally-saved', 0, null], ['key-b-0000001', 'locally-saved', 0, null]]);

    // Signed in again: the same entries go, in order, with their original keys.
    const again = make();
    expect((await again.runner.drain()).sent).toBe(2);
    expect(again.capture.mock.calls.map((call) => call[0].idempotencyKey)).toEqual(['key-a-0000001', 'key-b-0000001']);
  });

  it('does nothing while offline and sends when the browser is back', async () => {
    await store.put(draft(), [], null);
    online = false;
    const { runner, capture } = make();
    expect(await runner.drain()).toMatchObject({ offline: true, sent: 0 });
    expect(capture).not.toHaveBeenCalled();
    expect((await metaOf())?.state).toBe('locally-saved');
    online = true;
    expect((await runner.drain()).sent).toBe(1);
  });

  it('stops mid-pass when the browser goes offline', async () => {
    await store.put(draft({ idempotencyKey: 'key-a-0000001' }), [], null);
    clock += 10;
    await store.put(draft({ idempotencyKey: 'key-b-0000001' }), [], null);
    const { runner, capture } = make({ capture: vi.fn(async (e: { idempotencyKey: string }) => { online = false; return receipt(e.idempotencyKey); }) });
    const result = await runner.drain();
    expect(result).toMatchObject({ sent: 1, offline: true });
    expect(capture).toHaveBeenCalledTimes(1);
    expect((await store.listMeta()).map((m) => m.key)).toEqual(['key-b-0000001']);
  });
});

describe('CaptureQueueRunner: one runner', () => {
  it('answers busy and sends nothing when another tab holds the lock', async () => {
    await store.put(draft(), [], null);
    const { runner, capture } = make({}, { exclusive: async () => RUNNER_BUSY });
    expect(await runner.drain()).toMatchObject({ busy: true, sent: 0 });
    expect(capture).not.toHaveBeenCalled();
  });

  it('runs a pass inside the lock', async () => {
    await store.put(draft(), [], null);
    const enter = vi.fn();
    const { runner } = make({}, { exclusive: async (fn) => { enter(); return fn(); } });
    await runner.drain();
    expect(enter).toHaveBeenCalledTimes(1);
  });

  it('joins a call made during a pass and follows it with another, so a capture added meanwhile is not missed', async () => {
    await store.put(draft({ idempotencyKey: 'key-a-0000001' }), [], null);
    let releaseFirst!: () => void;
    const sent: string[] = [];
    const { runner } = make({
      capture: vi.fn(async (e: { idempotencyKey: string }) => {
        sent.push(e.idempotencyKey);
        if (e.idempotencyKey === 'key-a-0000001') await new Promise<void>((res) => { releaseFirst = res; });
        return receipt(e.idempotencyKey);
      }),
    });
    const first = runner.drain();
    await vi.waitFor(() => expect(sent).toEqual(['key-a-0000001']));
    clock += 10;
    await store.put(draft({ idempotencyKey: 'key-b-0000001' }), [], null);
    const joined = runner.drain();
    releaseFirst();
    const [a, b] = await Promise.all([first, joined]);
    expect(sent).toEqual(['key-a-0000001', 'key-b-0000001']);
    expect(a.sent).toBe(2);
    expect(b.sent).toBe(2);
  });
});
