import { describe, expect, it } from 'vitest';
import { HubApiError, UploadAbandonedError, type HubClient, type UploadSource } from '@dude-devtools/api-client';
import type { SaveSphereCaptureEnvelope, SaveSphereCaptureResponse } from '@dude-devtools/contracts/hub';
import { CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS, CAPTURE_QUEUE_MAX_ATTEMPTS } from '@dude-devtools/savesphere/capture-queue';
import { createUuidv7Generator } from '@dude-devtools/savesphere/ids';
import { MobileHubError } from '../../hub/types';
import { createFakeCaptureFs } from './capture-fs.testing';
import { CaptureQueueRunner, classifyCaptureError, createDeviceCapturePort, type CaptureBlockReason, type CaptureHubPort } from './runner';
import { createCaptureQueueStore } from './store';

type UploadArgs = Parameters<CaptureHubPort['upload']>[0];

function setup() {
  let clock = Date.parse('2026-12-08T10:00:00Z');
  const fs = createFakeCaptureFs();
  let counter = 0;
  const gen = createUuidv7Generator(() => clock, () => Uint8Array.from({ length: 10 }, (_, i) => (counter + i * 5) & 0xff));
  const store = createCaptureQueueStore({ fs, now: () => clock, newKey: () => { counter += 1; return gen(); } });
  const posts: SaveSphereCaptureEnvelope[] = [];
  const uploads: UploadArgs[] = [];
  const behaviour = {
    capture: (_envelope: SaveSphereCaptureEnvelope, _attempt: number): SaveSphereCaptureResponse | Error => ({ itemId: 'item-1', key: 'k', channel: 'quick', outcome: 'created', duplicate: false }),
    upload: (file: UploadArgs, _attempt: number): { uploadId: string; blobRef: string } | Error => ({ uploadId: file.uploadId ?? `up-${uploads.length}`, blobRef: 'upload:x' }),
  };
  const port: CaptureHubPort = {
    async capture(envelope) {
      posts.push(envelope);
      const result = behaviour.capture(envelope, posts.length);
      if (result instanceof Error) throw result;
      return { ...result, key: envelope.idempotencyKey };
    },
    async upload(file) {
      uploads.push(file);
      const result = behaviour.upload(file, uploads.length);
      if (result instanceof Error) throw result;
      file.onSession(result.uploadId);
      return result;
    },
  };
  const saved: string[] = [];
  const changes = { count: 0 };
  const state = { online: true, gate: null as CaptureBlockReason | null };
  const runner = new CaptureQueueRunner({
    store, port, deviceId: () => 'device-1', now: () => clock, random: () => 0.5, online: () => state.online, gate: () => state.gate,
    onChange: () => { changes.count += 1; }, onSaved: (key) => { saved.push(key); },
  });
  fs.addSource('u1', 40);
  fs.addSource('u2', 60);
  return { fs, store, runner, posts, uploads, behaviour, saved, state, advance: (ms: number) => { clock += ms; }, now: () => clock, changes };
}

const http = (status: number, code = 'x', reason?: string): HubApiError => new HubApiError(status, code, 'nope', reason);

describe('draining the queue', () => {
  it('uploads each file, posts the envelope with the capture key, treats 2xx as done and removes the directory', async () => {
    const t = setup();
    const capture = await t.store.create({ text: 'hello', url: 'https://example.com', files: [{ sourceUri: 'u1', name: 'a.txt', mime: 'text/plain' }, { sourceUri: 'u2', name: 'b.txt', mime: 'text/plain' }] });
    const result = await t.runner.drain();
    expect(result).toMatchObject({ sent: 1, failed: 0, retrying: 0, blocked: null });
    expect(t.uploads.map((u) => [u.name, u.size, u.uploadId, u.filePath.endsWith(`${capture.key}/${u.name === 'a.txt' ? 'files/000-a.txt' : 'files/001-b.txt'}`)])).toEqual([['a.txt', 40, null, true], ['b.txt', 60, null, true]]);
    expect(t.posts).toHaveLength(1);
    expect(t.posts[0]).toMatchObject({ idempotencyKey: capture.key, channel: 'quick', source: { deviceId: 'device-1' }, text: 'hello', url: 'https://example.com', files: ['up-1', 'up-2'] });
    expect(t.saved).toEqual([capture.key]);
    expect([...t.fs.files.keys()]).toEqual([]);
    expect(t.changes.count).toBeGreaterThan(0);
  });

  it('accepts a replay (200, duplicate: true) as done', async () => {
    const t = setup();
    await t.store.create({ text: 'hello' });
    t.behaviour.capture = () => ({ itemId: 'item-1', key: 'k', channel: 'quick', outcome: 'created', duplicate: true });
    expect(await t.runner.drain()).toMatchObject({ sent: 1 });
    expect(t.fs.files.size).toBe(0);
  });

  it('sends the oldest capture first and one at a time', async () => {
    const t = setup();
    const a = await t.store.create({ text: 'a' });
    t.advance(5);
    const b = await t.store.create({ text: 'b' });
    await t.runner.drain();
    expect(t.posts.map((p) => p.idempotencyKey)).toEqual([a.key, b.key]);
  });

  it('retries with the SAME key and the SAME upload session after a failed attempt', async () => {
    const t = setup();
    const capture = await t.store.create({ text: 'hello', files: [{ sourceUri: 'u1', name: 'a.txt', mime: 'text/plain' }] });
    t.behaviour.capture = (_e, attempt) => (attempt < 3 ? http(503) : { itemId: 'item-1', key: 'k', channel: 'quick', outcome: 'created', duplicate: attempt === 3 });
    const first = await t.runner.drain();
    expect(first).toMatchObject({ sent: 0, retrying: 1, blocked: null });
    const waiting = (await t.store.get(capture.key))!;
    expect(waiting.status).toEqual({ state: 'pending-upload', attempts: 1, nextAttemptAt: t.now() + Math.round(CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS[0]! * 1.0), failure: null });
    expect(waiting.uploads.uploads['files/000-a.txt']).toEqual({ uploadId: 'up-1', done: true, blobRef: 'upload:x' });
    // Not due yet: nothing is tried, nothing is counted.
    expect(await t.runner.drain()).toMatchObject({ sent: 0, retrying: 0, nextWakeAt: waiting.status.nextAttemptAt });
    expect(t.posts).toHaveLength(1);
    t.advance(5_000);
    expect(await t.runner.drain()).toMatchObject({ retrying: 1 });
    t.advance(30_000);
    expect(await t.runner.drain()).toMatchObject({ sent: 1 });
    expect(t.posts.map((p) => p.idempotencyKey)).toEqual([capture.key, capture.key, capture.key]);
    // The finished upload is never repeated, and the files list carries the one completed upload id every time.
    expect(t.uploads).toHaveLength(1);
    expect(t.posts.every((p) => p.files?.[0] === 'up-1')).toBe(true);
    expect(t.fs.files.size).toBe(0);
  });

  it('resumes the stored upload session after the app was killed mid-upload', async () => {
    const t = setup();
    const capture = await t.store.create({ files: [{ sourceUri: 'u1', name: 'a.txt', mime: 'text/plain' }] });
    t.behaviour.upload = (file) => { file.onSession('session-A'); return new Error('connection dropped'); };
    await t.runner.drain();
    expect((await t.store.get(capture.key))!.uploads.uploads['files/000-a.txt']).toEqual({ uploadId: 'session-A', done: false });
    t.behaviour.upload = (file) => ({ uploadId: file.uploadId ?? 'wrong', blobRef: 'upload:A' });
    t.advance(60_000);
    await t.runner.drain();
    expect(t.uploads.at(-1)?.uploadId).toBe('session-A');
    expect(t.posts.at(-1)?.files).toEqual(['session-A']);
  });

  it('forces a waiting capture when asked, ignoring its backoff', async () => {
    const t = setup();
    await t.store.create({ text: 'x' });
    t.behaviour.capture = (_e, attempt) => (attempt === 1 ? http(500) : { itemId: 'i', key: 'k', channel: 'quick', outcome: 'created', duplicate: false });
    await t.runner.drain();
    expect(await t.runner.drain()).toMatchObject({ sent: 0 });
    expect(await t.runner.drain({ force: true })).toMatchObject({ sent: 1 });
  });

  it('a capture added while a pass runs is not missed (the call joins the pass and a second pass follows)', async () => {
    const t = setup();
    await t.store.create({ text: 'a' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    t.behaviour.capture = () => ({ itemId: 'i', key: 'k', channel: 'quick', outcome: 'created', duplicate: false });
    const original = t.runner['deps'].port.capture;
    let first = true;
    (t.runner['deps'].port as { capture: CaptureHubPort['capture'] }).capture = async (envelope) => { if (first) { first = false; await gate; } return original(envelope); };
    const running = t.runner.drain();
    await t.store.create({ text: 'b' });
    const joined = t.runner.drain();
    release();
    const [a, b] = await Promise.all([running, joined]);
    expect(a.sent).toBe(2);
    expect(b.sent).toBe(2);
    expect(t.posts).toHaveLength(2);
  });
});

describe('what stops a pass and what it never counts', () => {
  it('a 401 stops the pass and keeps the queue: nothing is counted and the next capture is not tried', async () => {
    const t = setup();
    const a = await t.store.create({ text: 'a' });
    const b = await t.store.create({ text: 'b' });
    t.behaviour.capture = () => http(401, 'unauthorized');
    const result = await t.runner.drain();
    expect(result).toMatchObject({ sent: 0, failed: 0, retrying: 0, blocked: 'device-refused' });
    expect(t.posts).toHaveLength(1);
    for (const capture of [a, b]) expect((await t.store.get(capture.key))?.status).toMatchObject({ attempts: 0, failure: null });
    expect((await t.store.get(a.key))?.status.state).toBe('locally-saved');
    expect(t.fs.files.has(`${a.key}/failed.json`)).toBe(false);
    // The device is repaired: the very same captures go out with their own keys.
    t.behaviour.capture = () => ({ itemId: 'i', key: 'k', channel: 'quick', outcome: 'created', duplicate: false });
    expect(await t.runner.drain()).toMatchObject({ sent: 2, blocked: null });
    expect(t.posts.slice(1).map((p) => p.idempotencyKey)).toEqual([a.key, b.key]);
  });

  it('a 403 for the SaveSphere category is "category off", any other 403 "device refused", and neither marks a capture failed', async () => {
    const t = setup();
    const capture = await t.store.create({ text: 'a' });
    t.behaviour.capture = () => http(403, 'category-disabled');
    expect(await t.runner.drain()).toMatchObject({ blocked: 'category-off' });
    t.behaviour.capture = () => http(403, 'forbidden');
    expect(await t.runner.drain()).toMatchObject({ blocked: 'device-refused' });
    expect((await t.store.get(capture.key))?.status).toMatchObject({ state: 'locally-saved', attempts: 0 });
  });

  it('a 403 on an upload route stops the run too (the device lacks the category) and keeps the upload session', async () => {
    const t = setup();
    const capture = await t.store.create({ files: [{ sourceUri: 'u1', name: 'a.txt', mime: 'text/plain' }] });
    t.behaviour.upload = (file) => { file.onSession('session-B'); return http(403, 'category-disabled'); };
    expect(await t.runner.drain()).toMatchObject({ blocked: 'category-off', failed: 0 });
    expect((await t.store.get(capture.key))!.uploads.uploads['files/000-a.txt']).toEqual({ uploadId: 'session-B', done: false });
    expect(t.posts).toHaveLength(0);
  });

  it('a device that cannot prove itself or whose Hub moved on blocks without counting', async () => {
    const t = setup();
    await t.store.create({ text: 'a' });
    const reasons = new Map<MobileHubError['code'], CaptureBlockReason>([
      ['revoked', 'device-refused'], ['key-unavailable', 'device-refused'], ['key-rejected', 'device-refused'], ['not-enrolled', 'not-enrolled'],
      ['authority-changed', 'hub-unavailable'], ['pin-mismatch', 'hub-unavailable'], ['tls-untrusted', 'hub-unavailable'], ['incompatible', 'hub-unavailable'],
    ]);
    for (const [code, reason] of reasons) {
      t.behaviour.capture = () => new MobileHubError(code, 'x');
      expect(await t.runner.drain({ force: true })).toMatchObject({ blocked: reason, retrying: 0, failed: 0 });
    }
    expect((await t.store.scan()).captures[0]?.status.attempts).toBe(0);
  });

  it('offline: no call is made, nothing is counted and the wake time is reported', async () => {
    const t = setup();
    const capture = await t.store.create({ text: 'a' });
    t.state.online = false;
    expect(await t.runner.drain()).toMatchObject({ sent: 0, blocked: 'offline', nextWakeAt: null });
    expect(t.posts).toHaveLength(0);
    expect((await t.store.get(capture.key))?.status.attempts).toBe(0);
    t.state.online = true;
    expect(await t.runner.drain()).toMatchObject({ sent: 1 });
  });

  it('an outside gate (not enrolled, category off) is honoured before every capture', async () => {
    const t = setup();
    await t.store.create({ text: 'a' });
    t.state.gate = 'not-enrolled';
    expect(await t.runner.drain()).toMatchObject({ blocked: 'not-enrolled', sent: 0 });
    expect(t.posts).toHaveLength(0);
  });

  it('a network failure backs off and stops the pass (the cause is shared)', async () => {
    const t = setup();
    const a = await t.store.create({ text: 'a' });
    await t.store.create({ text: 'b' });
    t.behaviour.capture = () => new Error('The pinned Hub request could not be completed.');
    const result = await t.runner.drain();
    expect(result).toMatchObject({ sent: 0, retrying: 1, failed: 0, blocked: null });
    expect(t.posts).toHaveLength(1);
    expect((await t.store.get(a.key))?.status.state).toBe('pending-upload');
  });

  it('gives up after the shared attempt cap and shows the capture as failed', async () => {
    const t = setup();
    const capture = await t.store.create({ text: 'a' });
    t.behaviour.capture = () => http(503);
    let last = await t.runner.drain();
    for (let i = 1; i < CAPTURE_QUEUE_MAX_ATTEMPTS; i += 1) { t.advance(7 * 3_600_000); last = await t.runner.drain(); }
    expect(last).toMatchObject({ retrying: 1 });
    const read = (await t.store.get(capture.key))!;
    expect(read.status).toMatchObject({ state: 'failed', failure: 'gave-up', attempts: CAPTURE_QUEUE_MAX_ATTEMPTS });
    expect(t.posts).toHaveLength(CAPTURE_QUEUE_MAX_ATTEMPTS);
    t.advance(7 * 3_600_000);
    expect(await t.runner.drain({ force: true })).toMatchObject({ sent: 0 });
    expect(t.posts).toHaveLength(CAPTURE_QUEUE_MAX_ATTEMPTS);
  });
});

describe('what marks one capture failed and lets the pass go on', () => {
  it('a 4xx refusal writes failed.json and the next capture still goes out', async () => {
    const t = setup();
    const bad = await t.store.create({ text: 'bad' });
    const good = await t.store.create({ text: 'good' });
    t.behaviour.capture = (envelope) => (envelope.idempotencyKey === bad.key ? http(400, 'invalid') : { itemId: 'i', key: 'k', channel: 'quick', outcome: 'created', duplicate: false });
    const result = await t.runner.drain();
    expect(result).toMatchObject({ sent: 1, failed: 1, blocked: null });
    const failed = (await t.store.get(bad.key))!;
    expect(failed.status).toMatchObject({ state: 'failed', failure: 'refused', attempts: 1 });
    expect(failed.failed).toMatchObject({ failure: 'refused', status: 400, code: 'refused' });
    expect(t.fs.files.has(`${good.key}/envelope.json`)).toBe(false);
    // A failed capture is never tried again until the owner presses Retry.
    expect(await t.runner.drain({ force: true })).toMatchObject({ sent: 0, failed: 0 });
    await t.store.retry(bad.key);
    t.behaviour.capture = () => ({ itemId: 'i', key: 'k', channel: 'quick', outcome: 'created', duplicate: false });
    expect(await t.runner.drain()).toMatchObject({ sent: 1 });
    expect(t.fs.files.size).toBe(0);
  });

  it('a 413 is too large, an oversized text is refused without a request, and a missing staged file is failed without a request', async () => {
    const t = setup();
    const big = await t.store.create({ text: 'a' });
    t.behaviour.capture = () => http(413, 'payload-too-large');
    await t.runner.drain();
    expect((await t.store.get(big.key))?.status).toMatchObject({ state: 'failed', failure: 'too-large' });
    t.posts.length = 0;
    const key = '0198a1b2-0000-7000-8000-000000000040';
    t.fs.put(`${key}/envelope.json`, JSON.stringify({ version: 1, idempotencyKey: key, channel: 'share-android', clientAt: '2026-12-08T10:00:00.000Z', text: 'x'.repeat(300 * 1024), files: [] }));
    const gone = await t.store.create({ files: [{ sourceUri: 'u1', name: 'a.txt', mime: 'text/plain' }] });
    t.fs.files.delete(`${gone.key}/files/000-a.txt`);
    expect(await t.runner.drain()).toMatchObject({ failed: 2 });
    expect(t.posts).toHaveLength(0);
    expect(t.uploads).toHaveLength(0);
    expect((await t.store.get(key))?.failed).toMatchObject({ failure: 'too-large', code: 'text-too-large' });
    expect((await t.store.get(gone.key))?.failed).toMatchObject({ failure: 'refused', code: 'staged-file-missing' });
  });

  it('a lost upload session (404 on a resumed upload, or the capture naming an upload the Hub lost) starts the uploads again', async () => {
    const t = setup();
    const capture = await t.store.create({ files: [{ sourceUri: 'u1', name: 'a.txt', mime: 'text/plain' }] });
    await t.store.recordUpload(capture.key, 'files/000-a.txt', { uploadId: 'old', done: false });
    t.behaviour.upload = (file) => (file.uploadId === 'old' ? http(404, 'not-found') : { uploadId: 'fresh', blobRef: 'upload:fresh' });
    expect(await t.runner.drain()).toMatchObject({ retrying: 1 });
    expect((await t.store.get(capture.key))!.uploads.uploads).toEqual({});
    t.advance(10_000);
    expect(await t.runner.drain()).toMatchObject({ sent: 1 });
    expect(t.posts.at(-1)?.files).toEqual(['fresh']);

    const second = await t.store.create({ files: [{ sourceUri: 'u2', name: 'b.txt', mime: 'text/plain' }] });
    await t.store.recordUpload(second.key, 'files/000-b.txt', { uploadId: 'stale', done: true, blobRef: 'upload:stale' });
    let posts = 0;
    t.behaviour.capture = () => (++posts === 1 ? http(404, 'not-found', 'not-found') : { itemId: 'i', key: 'k', channel: 'quick', outcome: 'created', duplicate: false });
    expect(await t.runner.drain()).toMatchObject({ retrying: 1 });
    expect((await t.store.get(second.key))!.uploads.uploads).toEqual({});
  });

  it('a capture discarded while its attempt runs is simply gone: nothing is written back', async () => {
    const t = setup();
    const capture = await t.store.create({ text: 'a' });
    t.behaviour.capture = () => new Error('boom');
    const original = t.runner['deps'].port.capture;
    (t.runner['deps'].port as { capture: CaptureHubPort['capture'] }).capture = async (envelope) => { await t.store.discard(capture.key, true); return original(envelope); };
    expect(await t.runner.drain()).toMatchObject({ sent: 0, failed: 0, retrying: 0 });
    expect(t.fs.files.size).toBe(0);
  });

  it('abort stops the upload in flight, keeps the capture queued and counts nothing', async () => {
    const t = setup();
    const capture = await t.store.create({ files: [{ sourceUri: 'u1', name: 'a.txt', mime: 'text/plain' }] });
    (t.runner['deps'].port as { upload: CaptureHubPort['upload'] }).upload = (file) => new Promise((_resolve, reject) => {
      file.signal.addEventListener('abort', () => reject(Object.assign(new Error('The upload was cancelled.'), { name: 'AbortError' })));
      queueMicrotask(() => t.runner.abort());
    });
    const result = await t.runner.drain();
    expect(result).toMatchObject({ sent: 0, failed: 0, retrying: 0, blocked: null });
    expect((await t.store.get(capture.key))?.status).toMatchObject({ state: 'locally-saved', attempts: 0 });
  });
});

describe('classification', () => {
  it('maps the Hub layer to the queue verdicts', () => {
    expect(classifyCaptureError(http(401), 'post', false)).toEqual({ kind: 'blocked', reason: 'device-refused' });
    expect(classifyCaptureError(http(404), 'post', false)).toEqual({ kind: 'blocked', reason: 'hub-unavailable' });
    expect(classifyCaptureError(http(405), 'post', false)).toEqual({ kind: 'blocked', reason: 'hub-unavailable' });
    expect(classifyCaptureError(http(503, 'hub-transferred'), 'post', false)).toEqual({ kind: 'blocked', reason: 'hub-unavailable' });
    expect(classifyCaptureError(http(503, 'unavailable'), 'post', false)).toMatchObject({ kind: 'retry', stop: true });
    expect(classifyCaptureError(http(409), 'upload', true)).toMatchObject({ kind: 'retry', dropUploads: true, stop: false });
    expect(classifyCaptureError(http(429), 'post', false)).toMatchObject({ kind: 'retry', stop: true });
    expect(classifyCaptureError(http(408), 'post', false)).toMatchObject({ kind: 'retry', stop: true });
    expect(classifyCaptureError(http(507), 'upload', false)).toMatchObject({ kind: 'retry', stop: true });
    expect(classifyCaptureError(http(422), 'post', false)).toMatchObject({ kind: 'permanent', failure: 'refused' });
    expect(classifyCaptureError(new UploadAbandonedError('expired', 'x'), 'upload', true)).toMatchObject({ kind: 'retry', dropUploads: true });
    expect(classifyCaptureError(Object.assign(new Error('x'), { name: 'AbortError' }), 'upload', false)).toEqual({ kind: 'aborted' });
    expect(classifyCaptureError(new TypeError('Network request failed'), 'post', false)).toMatchObject({ kind: 'retry', code: 'network', stop: true });
  });
});

describe('the production port over the device session', () => {
  const marker: UploadSource = { size: 10, read: async () => new Uint8Array(0) };
  const native = { source: () => marker, sha256Hex: async () => 'b'.repeat(64) };

  function fakeApi() {
    const calls: string[] = [];
    const session = { uploadId: 'S1', state: 'open', size: 10, sha256: null, chunkSize: 10, chunkCount: 1, received: [] as [number, number][], receivedChunks: 0, receivedBytes: 0, createdAt: 'x', expiresAt: 'y', mime: null, name: null, blob: null, failure: null };
    const api = {
      createUpload: async () => { calls.push('create'); return session; },
      uploadStatus: async (_auth: unknown, id: string) => { calls.push(`status:${id}`); return session; },
      putUploadChunk: async (_auth: unknown, _id: string, index: number) => { calls.push(`put:${index}`); return { uploadId: 'S1', index, size: 10, sha256: 'b'.repeat(64), duplicate: false, receivedChunks: 1, receivedBytes: 10, expiresAt: 'y' }; },
      completeUpload: async () => { calls.push('complete'); return { uploadId: 'S1', state: 'complete', sha256: 'a'.repeat(64), size: 10, blobRef: 'upload:S1', expiresAt: 'y' }; },
      saveSphereCapture: async (_token: string, envelope: SaveSphereCaptureEnvelope) => { calls.push(`capture:${envelope.idempotencyKey}`); return { itemId: 'i', key: envelope.idempotencyKey, channel: envelope.channel, outcome: 'created', duplicate: false }; },
    };
    return { api, calls };
  }
  const file = (over: Partial<UploadArgs> = {}): UploadArgs => ({ filePath: 'file:///x/y', size: 10, name: 'a.txt', mime: 'text/plain', sha256: null, uploadId: null, onSession: () => undefined, signal: new AbortController().signal, ...over });

  it('runs uploadFileResumable over the file-range source with the device token and without a 403 retry', async () => {
    const { api, calls } = fakeApi();
    const seen: unknown[] = [];
    const port = createDeviceCapturePort({ withToken: async (fn, options) => { seen.push(options); return fn(api as unknown as HubClient, 'ddt_token'); } }, native);
    const sessions: string[] = [];
    await expect(port.upload(file({ onSession: (id) => sessions.push(id) }))).resolves.toEqual({ uploadId: 'S1', blobRef: 'upload:S1' });
    expect(calls).toEqual(['create', 'put:0', 'complete']);
    expect(sessions).toEqual(['S1']);
    await port.capture({ idempotencyKey: 'k'.repeat(8), channel: 'quick' });
    expect(calls.at(-1)).toBe(`capture:${'k'.repeat(8)}`);
    expect(seen).toEqual([{ authRetryOn403: false }, { authRetryOn403: false }]);
  });

  it('after an expired token the retried call resumes the session the first one opened instead of creating another', async () => {
    const { api, calls } = fakeApi();
    let attempt = 0;
    const flaky = { ...api, putUploadChunk: async (...args: Parameters<typeof api.putUploadChunk>) => { if (++attempt === 1) throw new HubApiError(401, 'unauthorized', 'expired'); return api.putUploadChunk(...args); } };
    const port = createDeviceCapturePort({
      async withToken(fn) {
        try { return await fn(flaky as unknown as HubClient, 'ddt_old'); } catch (error) { if (error instanceof HubApiError && error.status === 401) return fn(flaky as unknown as HubClient, 'ddt_new'); throw error; }
      },
    }, native);
    await port.upload(file());
    expect(calls.filter((c) => c === 'create')).toHaveLength(1);
    expect(calls).toContain('status:S1');
  });

  it('is sent without a whole-file hash when none is known and with it when it is', async () => {
    const { api } = fakeApi();
    const created: unknown[] = [];
    const spy = { ...api, createUpload: async (_a: unknown, body: unknown) => { created.push(body); return api.createUpload(); } };
    const port = createDeviceCapturePort({ withToken: (fn) => fn(spy as unknown as HubClient, 'ddt_t') }, native);
    await port.upload(file());
    await port.upload(file({ sha256: 'c'.repeat(64) }));
    expect(created).toEqual([{ size: 10, mime: 'text/plain', name: 'a.txt' }, { size: 10, sha256: 'c'.repeat(64), mime: 'text/plain', name: 'a.txt' }]);
  });
});
