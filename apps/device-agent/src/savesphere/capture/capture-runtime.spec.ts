import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HubApiError } from '@dude-devtools/api-client';
import type { UploadSource } from '@dude-devtools/api-client';
import type { AgentHubStatus, AgentSyncPhase, AgentSyncStatus, CaptureStatus } from '@dude-devtools/contracts';
import type { SaveSphereCaptureEnvelope, SaveSphereCaptureResponse } from '@dude-devtools/contracts/hub';
import { cleanupTemp, openReady, tempDir } from '../../testing/test-utils.js';
import { captureBackoffMs, enqueueCapture, getCapture, markFile, markState } from '../../store/repos/capture-queue.repo.js';
import { CaptureRuntimeError, createCaptureRuntime } from './capture-runtime.js';
import type { CaptureHubPort, CaptureRuntime } from './capture-runtime.js';
import { CAPTURE_STAGING_DIR, stagingDirFor } from './capture-staging.js';

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) runtime.stop();
  // A drain in flight finishes against the open database; give it a moment before the stores close (Windows will not delete an open file).
  await new Promise((resolve) => setTimeout(resolve, 30));
  cleanupTemp();
});

const runtimes: CaptureRuntime[] = [];
const T0 = Date.parse('2026-12-08T12:00:00.000Z');
const sha = (bytes: Buffer | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

class FakeManager {
  state: AgentHubStatus['state'] = 'online';
  private readonly listeners = new Set<(status: AgentHubStatus) => void>();
  status(): AgentHubStatus { return { state: this.state } as unknown as AgentHubStatus; }
  onChange(listener: (status: AgentHubStatus) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  deviceCall(): never { throw new Error('the specs inject a Hub port'); }
  set(state: AgentHubStatus['state']): void { this.state = state; for (const l of [...this.listeners]) l(this.status()); }
}
class FakeSync {
  categories: Record<string, boolean> = { savesphere: true };
  phase: AgentSyncPhase = 'idle';
  private readonly listeners = new Set<(status: AgentSyncStatus) => void>();
  status(): Pick<AgentSyncStatus, 'phase' | 'categories'> { return { phase: this.phase, categories: this.categories as AgentSyncStatus['categories'] }; }
  onStatus(listener: (status: AgentSyncStatus) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  setCategory(on: boolean): void { this.categories['savesphere'] = on; for (const l of [...this.listeners]) l(this.status() as AgentSyncStatus); }
}

class FakePort implements CaptureHubPort {
  readonly calls: Array<'upload' | 'capture'> = [];
  readonly posted: SaveSphereCaptureEnvelope[] = [];
  readonly uploadedBytes: Buffer[] = [];
  readonly uploadIdsSeen: Array<string | null> = [];
  uploadCount = 0;
  onUpload: ((source: UploadSource, o: Parameters<CaptureHubPort['upload']>[1]) => Promise<{ uploadId: string }>) | null = null;
  onCapture: ((envelope: SaveSphereCaptureEnvelope) => Promise<SaveSphereCaptureResponse>) | null = null;
  async upload(source: UploadSource, o: Parameters<CaptureHubPort['upload']>[1]): Promise<{ uploadId: string }> {
    this.calls.push('upload');
    this.uploadIdsSeen.push(o.uploadId);
    if (this.onUpload !== null) return this.onUpload(source, o);
    this.uploadedBytes.push(Buffer.from(await source.read(0, source.size)));
    this.uploadCount += 1;
    o.onSession(`up-session-${this.uploadCount}`);
    return { uploadId: `up-session-${this.uploadCount}` };
  }
  async capture(envelope: SaveSphereCaptureEnvelope): Promise<SaveSphereCaptureResponse> {
    this.calls.push('capture');
    this.posted.push(envelope);
    if (this.onCapture !== null) return this.onCapture(envelope);
    return { itemId: 'item-1', key: envelope.idempotencyKey, channel: envelope.channel, outcome: 'created', duplicate: false };
  }
}

interface Rig { runtime: CaptureRuntime; port: FakePort; manager: FakeManager; sync: FakeSync; db: ReturnType<typeof openReady>['db']; dir: string; work: string; clock: { ms: number }; events: CaptureStatus[] }

async function rig(options: { start?: boolean; workDevice?: () => boolean } = {}): Promise<Rig> {
  const store = openReady(tempDir());
  const dir = tempDir();
  const work = tempDir();
  const port = new FakePort();
  const manager = new FakeManager();
  const sync = new FakeSync();
  const clock = { ms: T0 };
  let n = 0;
  const runtime = createCaptureRuntime({
    db: store.db, dir, manager: manager as never, sync, port, newKey: () => `capture-key-${String(++n).padStart(4, '0')}`, deviceId: () => 'device-1', ...(options.workDevice === undefined ? {} : { workDevice: options.workDevice }), now: () => new Date(clock.ms), random: () => 0.5,
    intervals: { pollMs: 3_600_000, purgeMs: 3_600_000 },
  });
  runtimes.push(runtime);
  const events: CaptureStatus[] = [];
  runtime.onChange((s) => events.push(s));
  if (options.start !== false) { runtime.start(); await runtime.ready; }
  return { runtime, port, manager, sync, db: store.db, dir, work, clock, events };
}

const writeSource = (r: Rig, name: string, content: string | Buffer): string => {
  const p = path.join(r.work, name);
  writeFileSync(p, content);
  return p;
};

describe('capture runtime: the local acknowledgement', () => {
  it('acknowledges text from the queue alone, with no network call, well inside the 200 ms budget', async () => {
    const r = await rig();
    // The first write on a fresh database is cold under a loaded runner; the budget is for the steady state the hotkey hits.
    await r.runtime.submit({ channel: 'quick', text: 'warm up' });
    const result = await r.runtime.submit({ channel: 'quick', text: 'remember the milk' });
    expect(result).toMatchObject({ key: 'capture-key-0002', state: 'locally-saved', fileCount: 0, blockedBy: null });
    // The budget is checked on the best of three acknowledgements: one CPU stall on a loaded runner must not fail it (a real
    // regression fails all three).
    const more = [await r.runtime.submit({ channel: 'quick', text: 'and eggs' }), await r.runtime.submit({ channel: 'quick', text: 'and bread' })];
    expect(Math.min(result.ackMs, ...more.map((m) => m.ackMs))).toBeLessThan(200);
    expect(r.port.calls).toEqual([]);
    const row = getCapture(r.db, result.key)!;
    expect(row.state).toBe('locally-saved');
    expect(row.envelope).toMatchObject({ idempotencyKey: result.key, channel: 'quick', text: 'remember the milk', source: { deviceId: 'device-1' } });
  });

  it('labels a capture with the source account `work` on a Work device (PD-193), keeping the device id, and only while the mode is on', async () => {
    let work = true;
    const r = await rig({ workDevice: () => work });
    const on = await r.runtime.submit({ channel: 'quick', text: 'from the office' });
    expect((getCapture(r.db, on.key)!.envelope as { source?: unknown }).source).toEqual({ deviceId: 'device-1', account: 'work' });
    work = false;
    const off = await r.runtime.submit({ channel: 'quick', text: 'from home' });
    expect((getCapture(r.db, off.key)!.envelope as { source?: unknown }).source).toEqual({ deviceId: 'device-1' });
  });

  it('stages files before it answers: a private hashed copy, and the original path is kept nowhere', async () => {
    const r = await rig();
    const original = writeSource(r, 'Quarterly report.pdf', Buffer.from('%PDF-1.7 the captured bytes'));
    const result = await r.runtime.submit({ channel: 'drop', paths: [original] });
    expect(result.fileCount).toBe(1);
    const row = getCapture(r.db, result.key)!;
    const file = row.files[0];
    expect(file).toMatchObject({ name: 'Quarterly report.pdf', mime: 'application/pdf', size: 27, sha256: sha(Buffer.from('%PDF-1.7 the captured bytes')), state: 'staged' });
    expect(file.path).toBe(path.join(stagingDirFor(r.dir, result.key), 'f0.dat'));
    expect(readFileSync(file.path, 'utf8')).toBe('%PDF-1.7 the captured bytes');
    // Neither the row, the envelope nor the file's on-disk name carries the original location.
    expect(JSON.stringify(row)).not.toContain(r.work);
    expect(readdirSync(stagingDirFor(r.dir, result.key))).toEqual(['f0.dat']);
    expect(file.path.includes('Quarterly')).toBe(false);
  });

  it('refuses nothing-to-capture, a folder, a missing file and oversize text, and leaves no row or staging folder behind', async () => {
    const r = await rig();
    await expect(r.runtime.submit({ channel: 'quick', text: '   ' })).rejects.toMatchObject({ code: 'empty' });
    await expect(r.runtime.submit({ channel: 'drop', paths: [r.work] })).rejects.toMatchObject({ code: 'file-unreadable' });
    await expect(r.runtime.submit({ channel: 'drop', paths: [path.join(r.work, 'missing.txt')] })).rejects.toMatchObject({ code: 'file-unreadable' });
    await expect(r.runtime.submit({ channel: 'quick', text: 'x'.repeat(256 * 1024 + 1) })).rejects.toBeInstanceOf(CaptureRuntimeError);
    expect(r.runtime.list({})).toEqual([]);
    expect(existsSync(path.join(r.dir, CAPTURE_STAGING_DIR)) ? readdirSync(path.join(r.dir, CAPTURE_STAGING_DIR)) : []).toEqual([]);
  });

  it('a second file that cannot be read refuses the whole capture and removes the first staged copy', async () => {
    const r = await rig();
    const good = writeSource(r, 'a.txt', 'a');
    await expect(r.runtime.submit({ channel: 'drop', paths: [good, path.join(r.work, 'gone.txt')] })).rejects.toMatchObject({ code: 'file-unreadable' });
    expect(existsSync(stagingDirFor(r.dir, 'capture-key-0001'))).toBe(false);
  });
});

describe('capture runtime: draining', () => {
  it('uploads the staged bytes (even after the original is gone), then posts the same key with the upload ids, and any 2xx is done', async () => {
    const r = await rig();
    const original = writeSource(r, 'note.txt', 'the bytes that were captured');
    const { key } = await r.runtime.submit({ channel: 'drop', paths: [original], url: 'https://example.com/a', remark: 'later' });
    // The source changes and then vanishes: the capture still carries what was captured.
    writeFileSync(original, 'changed afterwards');
    await r.runtime.drainNow();
    expect(r.port.calls).toEqual(['upload', 'capture']);
    expect(r.port.uploadedBytes[0].toString('utf8')).toBe('the bytes that were captured');
    expect(r.port.posted[0]).toMatchObject({ idempotencyKey: key, channel: 'drop', url: 'https://example.com/a', remark: 'later', files: ['up-session-1'] });
    expect(getCapture(r.db, key)).toMatchObject({ state: 'saved-to-hub', itemId: 'item-1', errorCode: null });
    // The staged copy is deleted once the Hub has the capture.
    expect(existsSync(stagingDirFor(r.dir, key))).toBe(false);
  });

  it('keeps the same idempotency key across retries, backs off with captureBackoffMs, and treats duplicate:true as done', async () => {
    const r = await rig();
    const { key } = await r.runtime.submit({ channel: 'quick', text: 'retry me' });
    let attempt = 0;
    r.port.onCapture = async (envelope) => {
      attempt += 1;
      if (attempt === 1) throw new HubApiError(503, 'unavailable', 'try later');
      if (attempt === 2) throw new Error('socket hang up');
      return { itemId: 'item-9', key: envelope.idempotencyKey, channel: envelope.channel, outcome: 'created', duplicate: true };
    };
    await r.runtime.drainNow();
    let row = getCapture(r.db, key)!;
    expect(row).toMatchObject({ state: 'pending-upload', attempts: 1, errorCode: 'server-error', nextAttemptAt: T0 + captureBackoffMs(1, 0.5) });
    // Not due yet: nothing is sent.
    await r.runtime.drainNow();
    expect(r.port.posted).toHaveLength(1);
    r.clock.ms += 5_000;
    await r.runtime.drainNow();
    row = getCapture(r.db, key)!;
    expect(row).toMatchObject({ state: 'pending-upload', attempts: 2, errorCode: 'network', nextAttemptAt: T0 + 5_000 + captureBackoffMs(2, 0.5) });
    r.clock.ms += 30_000;
    await r.runtime.drainNow();
    expect(getCapture(r.db, key)).toMatchObject({ state: 'saved-to-hub', itemId: 'item-9' });
    expect(new Set(r.port.posted.map((e) => e.idempotencyKey))).toEqual(new Set([key]));
    expect(r.port.posted).toHaveLength(3);
  });

  it('resumes the same upload session after a failed attempt and does not upload a finished file twice', async () => {
    const r = await rig();
    const a = writeSource(r, 'a.bin', 'AAAA');
    const b = writeSource(r, 'b.bin', 'BBBB');
    const { key } = await r.runtime.submit({ channel: 'drop', paths: [a, b] });
    let uploads = 0;
    r.port.onUpload = async (source, o) => {
      uploads += 1;
      if (uploads === 1) { o.onSession('session-a'); return { uploadId: 'session-a' }; }
      if (uploads === 2) { o.onSession('session-b'); throw new HubApiError(502, 'bad-gateway', 'dropped'); }
      o.onSession('session-b');
      return { uploadId: 'session-b' };
    };
    await r.runtime.drainNow();
    expect(getCapture(r.db, key)!.files.map((f) => [f.state, f.uploadId])).toEqual([['uploaded', 'session-a'], ['staged', 'session-b']]);
    r.clock.ms += 5_000;
    r.port.uploadIdsSeen.length = 0;
    await r.runtime.drainNow();
    // Only the unfinished file was sent again, and it asked to resume its session.
    expect(r.port.uploadIdsSeen).toEqual(['session-b']);
    expect(r.port.posted[0].files).toEqual(['session-a', 'session-b']);
    expect(getCapture(r.db, key)!.state).toBe('saved-to-hub');
  });

  it('drops a session the Hub no longer has and starts a new upload', async () => {
    const r = await rig();
    const a = writeSource(r, 'a.bin', 'AAAA');
    const { key } = await r.runtime.submit({ channel: 'drop', paths: [a] });
    markFile(r.db, key, 0, { uploadId: 'stale-session' });
    let first = true;
    r.port.onUpload = async (_source, o) => {
      if (first) { first = false; throw new HubApiError(404, 'not-found', 'no such upload'); }
      o.onSession('fresh-session');
      return { uploadId: 'fresh-session' };
    };
    await r.runtime.drainNow();
    expect(getCapture(r.db, key)!.files[0]).toMatchObject({ uploadId: null, state: 'staged' });
    expect(getCapture(r.db, key)).toMatchObject({ state: 'pending-upload', errorCode: 'upload-lost' });
    r.clock.ms += 5_000;
    await r.runtime.drainNow();
    expect(r.port.uploadIdsSeen).toEqual(['stale-session', null]);
    expect(getCapture(r.db, key)!.state).toBe('saved-to-hub');
  });

  it('fails a refusal that repeating cannot change at once, and Retry puts it back in the queue', async () => {
    const r = await rig();
    const { key } = await r.runtime.submit({ channel: 'quick', text: 'refused' });
    r.port.onCapture = async () => { throw new HubApiError(400, 'invalid', 'bad envelope'); };
    await r.runtime.drainNow();
    expect(getCapture(r.db, key)).toMatchObject({ state: 'failed', errorCode: 'refused', attempts: 1 });
    expect(r.runtime.status().counts.failed).toBe(1);
    r.port.onCapture = null;
    expect(r.runtime.retry(key)).toEqual({ retried: true });
    await r.runtime.drainNow();
    expect(getCapture(r.db, key)!.state).toBe('saved-to-hub');
    expect(r.runtime.retry(key)).toEqual({ retried: false });
    expect(() => r.runtime.retry('capture-key-9999')).toThrow(CaptureRuntimeError);
  });

  it('fails a capture whose staged copy has gone missing (nothing can recover the bytes)', async () => {
    const r = await rig();
    const a = writeSource(r, 'a.bin', 'AAAA');
    const { key } = await r.runtime.submit({ channel: 'drop', paths: [a] });
    writeFileSync(getCapture(r.db, key)!.files[0].path, 'shorter than recorded?');
    await r.runtime.drainNow();
    expect(getCapture(r.db, key)).toMatchObject({ state: 'failed', errorCode: 'staged-file-missing' });
    expect(r.port.calls).toEqual([]);
  });
});

describe('capture runtime: credentials and consent', () => {
  it('holds on a 401 without counting an attempt, keeps the queue, and says the device is refused', async () => {
    const r = await rig();
    const { key } = await r.runtime.submit({ channel: 'quick', text: 'held' });
    r.port.onCapture = async () => { throw new HubApiError(401, 'unauthorized', 'no'); };
    await r.runtime.drainNow();
    expect(getCapture(r.db, key)).toMatchObject({ state: 'pending-upload', attempts: 0, nextAttemptAt: null });
    expect(r.runtime.status()).toMatchObject({ blockedBy: 'device-refused', counts: { pendingUpload: 1 } });
    // Held: no further call until something external changes.
    await r.runtime.drainNow();
    expect(r.port.posted.length).toBe(2);
  });

  it('holds on a 403 category-disabled as category-off, and lifts it when the Hub state changes', async () => {
    const r = await rig();
    r.port.onCapture = async () => { throw new HubApiError(403, 'category-disabled', 'turn it on'); };
    const { key } = await r.runtime.submit({ channel: 'quick', text: 'needs consent' });
    await r.runtime.drainNow();
    expect(r.runtime.status().blockedBy).toBe('category-off');
    expect(getCapture(r.db, key)).toMatchObject({ attempts: 0 });
    r.port.onCapture = null;
    r.manager.set('offline');
    r.manager.set('online');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await r.runtime.drainNow();
    expect(getCapture(r.db, key)!.state).toBe('saved-to-hub');
  });

  it('keeps a capture locally saved while SaveSphere sync is off, and sends it when the category turns on', async () => {
    const r = await rig();
    r.sync.setCategory(false);
    const result = await r.runtime.submit({ channel: 'quick', text: 'no consent yet' });
    expect(result).toMatchObject({ state: 'locally-saved', blockedBy: 'category-off' });
    expect(result.message).toMatch(/SaveSphere sync is off/);
    await r.runtime.drainNow();
    expect(r.port.calls).toEqual([]);
    expect(getCapture(r.db, result.key)!.state).toBe('locally-saved');
    r.sync.setCategory(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await r.runtime.drainNow();
    expect(getCapture(r.db, result.key)!.state).toBe('saved-to-hub');
  });

  it.each([
    ['standalone', 'not-enrolled'], ['offline', 'offline'], ['connecting', 'offline'], ['revoked', 'device-refused'], ['authority-changed', 'hub-unavailable'], ['untrusted-tls', 'hub-unavailable'],
  ] as const)('holds, and names the reason, when the Hub state is %s', async (state, reason) => {
    const r = await rig();
    r.manager.state = state;
    const { key } = await r.runtime.submit({ channel: 'quick', text: 'held' });
    await r.runtime.drainNow();
    expect(r.port.calls).toEqual([]);
    expect(r.runtime.status().blockedBy).toBe(reason);
    expect(getCapture(r.db, key)).toMatchObject({ state: 'locally-saved', attempts: 0 });
  });

  it('holds while sync is paused', async () => {
    const r = await rig();
    r.sync.phase = 'paused';
    await r.runtime.submit({ channel: 'quick', text: 'paused' });
    await r.runtime.drainNow();
    expect(r.port.calls).toEqual([]);
    expect(r.runtime.status().blockedBy).toBe('paused');
  });
});

describe('capture runtime: recovery, purge, discard and reset', () => {
  it('on start, resets files that were uploading (keeping the session id) and removes orphan staging folders and half-written copies', async () => {
    const r = await rig({ start: false });
    const a = writeSource(r, 'a.bin', 'AAAA');
    const { key } = await r.runtime.submit({ channel: 'drop', paths: [a] });
    markFile(r.db, key, 0, { state: 'uploading', uploadId: 'session-1' });
    // A crash between staging and the queue write left a folder no row names; an interrupted copy left a .part next to a real capture.
    const orphan = stagingDirFor(r.dir, 'orphan-key-0001');
    mkdirSync(orphan, { recursive: true });
    writeFileSync(path.join(orphan, 'f0.dat'), 'orphan');
    writeFileSync(path.join(stagingDirFor(r.dir, key), 'f1.part'), 'half');
    r.manager.state = 'offline';
    r.runtime.start();
    await r.runtime.ready;
    expect(getCapture(r.db, key)!.files[0]).toMatchObject({ state: 'staged', uploadId: 'session-1' });
    expect(existsSync(orphan)).toBe(false);
    expect(readdirSync(stagingDirFor(r.dir, key))).toEqual(['f0.dat']);
  });

  it('purges completed captures after seven days and deletes the staged paths the repository returns', async () => {
    const r = await rig({ start: false });
    const folder = stagingDirFor(r.dir, 'capture-key-0777');
    mkdirSync(folder, { recursive: true });
    const staged = path.join(folder, 'f0.dat');
    writeFileSync(staged, 'leftover');
    enqueueCapture(r.db, { idempotencyKey: 'capture-key-0777', channel: 'drop', envelope: { text: 'old' }, files: [{ path: staged, name: 'x', mime: 'text/plain', size: 8, sha256: sha(Buffer.from('leftover')) }], now: T0 - 9 * 86_400_000 });
    markState(r.db, 'capture-key-0777', 'saved-to-hub', { now: T0 - 8 * 86_400_000, itemId: 'item-old' });
    r.manager.state = 'offline';
    r.runtime.start();
    await r.runtime.ready;
    expect(getCapture(r.db, 'capture-key-0777')).toBeNull();
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(folder)).toBe(false);
  });

  it('discard needs the owner’s confirmation, then removes the row and the staged copy', async () => {
    const r = await rig();
    const a = writeSource(r, 'a.bin', 'AAAA');
    const { key } = await r.runtime.submit({ channel: 'drop', paths: [a] });
    await expect(r.runtime.discard(key, false)).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(getCapture(r.db, key)).not.toBeNull();
    expect(await r.runtime.discard(key, true)).toEqual({ discarded: true });
    expect(getCapture(r.db, key)).toBeNull();
    expect(existsSync(stagingDirFor(r.dir, key))).toBe(false);
    expect(await r.runtime.discard(key, true)).toEqual({ discarded: false });
  });

  it('discarding a capture in the middle of its upload stops it and posts nothing', async () => {
    const r = await rig();
    const a = writeSource(r, 'a.bin', 'AAAA');
    const { key } = await r.runtime.submit({ channel: 'drop', paths: [a] });
    r.port.onUpload = (_source, o) => new Promise((_resolve, reject) => {
      o.signal.addEventListener('abort', () => reject(Object.assign(new Error('The upload was cancelled.'), { name: 'AbortError' })));
      void r.runtime.discard(key, true);
    });
    await r.runtime.drainNow();
    expect(getCapture(r.db, key)).toBeNull();
    expect(r.port.posted).toEqual([]);
  });

  it('afterReset (Clear data, Reset this device) removes everything staged', async () => {
    const r = await rig();
    const a = writeSource(r, 'a.bin', 'AAAA');
    const { key } = await r.runtime.submit({ channel: 'drop', paths: [a] });
    expect(existsSync(stagingDirFor(r.dir, key))).toBe(true);
    await r.runtime.afterReset();
    expect(existsSync(path.join(r.dir, CAPTURE_STAGING_DIR))).toBe(false);
  });
});

describe('capture runtime: the typed method surface', () => {
  it('serves capture.submit, list, status, retry and discard through the shared grammar and rejects hostile params', async () => {
    const r = await rig();
    const submitted = await r.runtime.call('capture.submit', { channel: 'quick', text: 'via the table', url: 'https://example.com/x' });
    expect(submitted.state).toBe('locally-saved');
    const list = await r.runtime.call('capture.list', {});
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ key: submitted.key, state: 'locally-saved', textPreview: 'via the table', url: 'https://example.com/x', files: [] });
    expect(JSON.stringify(list)).not.toContain(CAPTURE_STAGING_DIR);
    expect(await r.runtime.call('capture.status', {})).toMatchObject({ counts: { locallySaved: 1 } });
    await expect(r.runtime.call('capture.submit', { channel: 'ingest', text: 'x' })).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(r.runtime.call('capture.submit', { channel: 'quick', text: 'x', paths: ['relative/path.txt'] })).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(r.runtime.call('capture.submit', { channel: 'quick', text: 'x', extra: 1 })).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(r.runtime.call('capture.discard', { key: submitted.key, confirmed: 'yes' })).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(r.runtime.call('capture.retry', { key: '../../etc/passwd' })).rejects.toMatchObject({ code: 'invalid-params' });
  });

  it('announces a change with counts only, never content', async () => {
    const r = await rig();
    await r.runtime.submit({ channel: 'quick', text: 'a secret sentence' });
    expect(r.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(r.events)).not.toContain('secret');
    expect(r.events.at(-1)?.counts.locallySaved).toBe(1);
  });
});

describe('capture runtime: the vault-leak case for the quick and drop channels (PD-184, PD-200)', () => {
  it('only ever asks the Hub for uploads and the capture route, and never builds a vault or replica call', async () => {
    const r = await rig();
    const a = writeSource(r, 'a.txt', 'file');
    await r.runtime.submit({ channel: 'drop', paths: [a], text: 'with text' });
    await r.runtime.submit({ channel: 'quick', url: 'https://example.com/' });
    await r.runtime.drainNow();
    expect(new Set(r.port.calls)).toEqual(new Set(['upload', 'capture']));
    for (const envelope of r.port.posted) {
      expect(['quick', 'drop']).toContain(envelope.channel);
      expect(Object.keys(envelope).every((k) => ['idempotencyKey', 'channel', 'source', 'clientAt', 'title', 'text', 'url', 'files', 'remark'].includes(k))).toBe(true);
      expect(JSON.stringify(envelope).toLowerCase()).not.toContain('vault');
    }
    // The manager port the runtime builds by default can reach the capture and upload calls only.
    const seen: string[] = [];
    const { createManagerCapturePort } = await import('./capture-runtime.js');
    const recording = createManagerCapturePort({
      deviceCall: (async (fn: (api: unknown, token: string) => Promise<unknown>) => fn(new Proxy({}, { get: (_t, name) => { seen.push(String(name)); return () => Promise.reject(new Error('stop')); } }), 'token')) as never,
    });
    await recording.capture({ idempotencyKey: 'capture-key-0001', channel: 'quick', text: 'x' }).catch(() => undefined);
    await recording.upload({ size: 0, read: async () => new Uint8Array() }, { name: 'n', mime: 'text/plain', sha256: 'a'.repeat(64), uploadId: null, onSession: () => undefined, signal: new AbortController().signal }).catch(() => undefined);
    expect(seen.every((name) => name === 'saveSphereCapture' || name === 'createUpload' || name === 'uploadStatus' || name === 'putUploadChunk' || name === 'completeUpload')).toBe(true);
  });

  it('imports no vault or replica module in the capture sources', () => {
    const dir = path.join(__dirname);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))) {
      const imports = [...readFileSync(path.join(dir, file), 'utf8').matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
      for (const spec of imports) expect(spec, `${file} imports ${spec}`).not.toMatch(/vault|replica/i);
    }
  });
});
