import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WATCH_CAPTURE_AGENT_METHODS, normalizeWatchPath } from '@dude-devtools/contracts';
import type { AgentHubStatus, AgentSyncPhase, AgentSyncStatus } from '@dude-devtools/contracts';
import type { SaveSphereCaptureEnvelope, SaveSphereCaptureResponse } from '@dude-devtools/contracts/hub';
import { cleanupTemp, openReady, tempDir } from '../../testing/test-utils.js';
import { getCapture } from '../../store/repos/capture-queue.repo.js';
import { createCaptureRuntime } from './capture-runtime.js';
import type { CaptureHubPort, CaptureRuntime } from './capture-runtime.js';
import { stagingDirFor } from './capture-staging.js';

const runtimes: CaptureRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) runtime.stop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  cleanupTemp();
});

const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const T0 = Date.parse('2026-12-09T12:00:00.000Z');

class Manager {
  status(): AgentHubStatus { return { state: 'online' } as unknown as AgentHubStatus; }
  onChange(): () => void { return () => undefined; }
  deviceCall(): never { throw new Error('the specs inject a Hub port'); }
}
class Sync {
  phase: AgentSyncPhase = 'idle';
  status(): Pick<AgentSyncStatus, 'phase' | 'categories'> { return { phase: this.phase, categories: { savesphere: true } as unknown as AgentSyncStatus['categories'] }; }
  onStatus(): () => void { return () => undefined; }
}
class Port implements CaptureHubPort {
  posted: SaveSphereCaptureEnvelope[] = [];
  async upload(): Promise<{ uploadId: string }> { return { uploadId: 'up-1' }; }
  async capture(envelope: SaveSphereCaptureEnvelope): Promise<SaveSphereCaptureResponse> {
    this.posted.push(envelope);
    return { itemId: 'item-1', key: envelope.idempotencyKey, channel: envelope.channel, outcome: 'created', duplicate: false };
  }
}

async function rig(work = false, device: string | null = 'device-1') {
  const store = openReady(tempDir());
  const dir = tempDir();
  const src = tempDir();
  const port = new Port();
  const runtime = createCaptureRuntime({
    db: store.db, dir, manager: new Manager() as never, sync: new Sync(), port, newKey: () => 'capture-key-0001', deviceId: () => device, workDevice: () => work, now: () => new Date(T0), random: () => 0.5,
    intervals: { pollMs: 3_600_000, purgeMs: 3_600_000 },
  });
  runtimes.push(runtime);
  return { runtime, port, db: store.db, dir, src };
}
const write = (src: string, name: string, content: string | Buffer): string => { const p = path.join(src, name); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, content); return p; };
const fileParams = (abs: string, body: Buffer, extra: Record<string, unknown> = {}) => ({ folderId: 'folder-1', relPath: path.basename(abs), absPath: abs, kind: 'file' as const, contentHash: sha(body), previousHash: null, maxFileBytes: 1024 * 1024, ...extra });

describe('watched-folder capture (Agent side, PD-184, PD-185, PD-194)', () => {
  it('queues a file on the existing capture queue as channel watch-folder with a staged copy, a version key and the folder-relative path only', async () => {
    const r = await rig();
    const body = Buffer.from('%PDF report v1');
    const abs = write(r.src, 'Report.PDF', body);
    const result = await r.runtime.callWatch('watch.capture', fileParams(abs, body, { relPath: 'docs/Report.PDF' }));
    expect(result).toMatchObject({ created: true, sha256: sha(body), size: body.length, blockedBy: null });
    const row = getCapture(r.db, result.key)!;
    expect(row.channel).toBe('watch-folder');
    expect(result.key).toMatch(/^[0-9a-f]{64}$/);
    const normalized = normalizeWatchPath(abs);
    expect(row.envelope).toMatchObject({
      idempotencyKey: result.key, channel: 'watch-folder', source: { deviceId: 'device-1', sourceId: 'docs/Report.PDF' },
      versionKey: sha(`watch-version:v1\ndevice-1\n${normalized}`),
    });
    expect(JSON.stringify(row)).not.toContain(r.src);
    expect(readFileSync(row.files[0].path)).toEqual(body);
    expect(row.files[0]).toMatchObject({ sha256: sha(body), state: 'staged', name: 'Report.PDF', mime: 'application/pdf' });
  });

  it('queues a note with its text (no file) and a title', async () => {
    const r = await rig();
    const text = '# Plan\n\nBuy milk';
    const abs = write(r.src, 'plan.md', text);
    const result = await r.runtime.callWatch('watch.capture', { folderId: 'folder-1', relPath: 'plan.md', absPath: abs, kind: 'note', contentHash: sha(text), previousHash: null, text, title: 'plan', maxFileBytes: 1_000_000 });
    const row = getCapture(r.db, result.key)!;
    expect(row.files).toEqual([]);
    expect(row.envelope).toMatchObject({ channel: 'watch-folder', text, title: 'plan' });
  });

  it('uses one version key for every edit of a path (case-insensitive on Windows) and a distinct idempotency key per transition', async () => {
    const r = await rig();
    const a = Buffer.from('A');
    const b = Buffer.from('B');
    const abs = write(r.src, 'x.bin', a);
    const first = await r.runtime.callWatch('watch.capture', fileParams(abs, a));
    writeFileSync(abs, b);
    const second = await r.runtime.callWatch('watch.capture', fileParams(abs, b, { previousHash: sha(a) }));
    writeFileSync(abs, a);
    const third = await r.runtime.callWatch('watch.capture', fileParams(abs, a, { previousHash: sha(b) }));
    expect(new Set([first.key, second.key, third.key]).size).toBe(3);
    const versionKeys = [first, second, third].map((x) => (getCapture(r.db, x.key)!.envelope as { versionKey: string }).versionKey);
    expect(new Set(versionKeys).size).toBe(1);
    // The same transition again is a no-op, not a second capture.
    const again = await r.runtime.callWatch('watch.capture', fileParams(abs, a, { previousHash: sha(b) }));
    expect(again).toMatchObject({ key: third.key, created: false });
    // A different case of the same Windows path is the same version key. An explicit Windows-form path, so this also holds on the Linux CI runner,
    // where the temp folder is a POSIX path and POSIX paths are (correctly) case-sensitive.
    if (process.platform === 'win32') expect(normalizeWatchPath(abs.toUpperCase())).toBe(normalizeWatchPath(abs));
    expect(normalizeWatchPath('C:\\Users\\Owner\\Watch\\X.BIN')).toBe(normalizeWatchPath('c:\\users\\owner\\watch\\x.bin'));
    expect(normalizeWatchPath('/tmp/Watch/X.BIN')).not.toBe(normalizeWatchPath('/tmp/watch/x.bin'));
  });

  it('refuses a file that changed while it was read, one over the folder limit, and a missing file, leaving no row or staging folder', async () => {
    const r = await rig();
    const body = Buffer.from('half written');
    const abs = write(r.src, 'f.bin', body);
    await expect(r.runtime.callWatch('watch.capture', fileParams(abs, Buffer.from('something else')))).rejects.toMatchObject({ code: 'changed-while-reading' });
    await expect(r.runtime.callWatch('watch.capture', fileParams(abs, body, { maxFileBytes: 5 }))).rejects.toMatchObject({ code: 'too-large' });
    await expect(r.runtime.callWatch('watch.capture', fileParams(path.join(r.src, 'gone.bin'), body))).rejects.toMatchObject({ code: 'file-unreadable' });
    await expect(r.runtime.callWatch('watch.capture', fileParams(r.src, body))).rejects.toMatchObject({ code: 'file-unreadable' });
    expect(r.runtime.status().counts).toEqual({ locallySaved: 0, pendingUpload: 0, savedToHub: 0, failed: 0 });
    for (const attempt of [sha('watch-folder:device-1:' + normalizeWatchPath(abs) + ':>' + sha('something else'))]) expect(existsSync(stagingDirFor(r.dir, attempt))).toBe(false);
  });

  it('never modifies or removes the source file', async () => {
    const r = await rig();
    const body = Buffer.from('keep me');
    const abs = write(r.src, 'keep.bin', body);
    await r.runtime.callWatch('watch.capture', fileParams(abs, body));
    expect(readFileSync(abs)).toEqual(body);
  });

  it('labels a capture on a Work device and requires a device identity', async () => {
    const r = await rig(true);
    const body = Buffer.from('w');
    const abs = write(r.src, 'w.bin', body);
    const result = await r.runtime.callWatch('watch.capture', fileParams(abs, body));
    expect((getCapture(r.db, result.key)!.envelope as { source: unknown }).source).toEqual({ deviceId: 'device-1', sourceId: 'w.bin', account: 'work' });
    const anonymous = await rig(false, null);
    await expect(anonymous.runtime.callWatch('watch.capture', fileParams(abs, body))).rejects.toMatchObject({ code: 'no-device' });
  });

  it('keeps the journal: record, look up, page in path order, count by outcome, forget one file or the folder', async () => {
    const r = await rig(true);
    const entry = (p: string, outcome: string, extra: Record<string, unknown> = {}) => ({ path: p, size: 3, mtimeMs: 1000.9, contentHash: sha(p), outcome, reason: null, capturedKey: null, ...extra });
    expect(await r.runtime.callWatch('watch.journal.record', { folderId: 'folder-1', entries: [entry('b.md', 'captured'), entry('a/z.md', 'baseline', { contentHash: null }), entry('big.bin', 'skipped', { reason: 'size-limit' }), entry('old.md', 'gone')] })).toEqual({ recorded: 4 });
    expect(await r.runtime.callWatch('watch.journal.lookup', { folderId: 'folder-1', paths: ['b.md', 'nope.md'] })).toEqual([entry('b.md', 'captured', { mtimeMs: 1000 })]);
    const page1 = await r.runtime.callWatch('watch.journal.page', { folderId: 'folder-1', after: null, limit: 2 });
    expect(page1.entries.map((e) => e.path)).toEqual(['a/z.md', 'b.md']);
    expect(page1.next).toBe('b.md');
    const page2 = await r.runtime.callWatch('watch.journal.page', { folderId: 'folder-1', after: page1.next, limit: 2 });
    expect(page2.entries.map((e) => e.path)).toEqual(['big.bin', 'old.md']);
    const counts = await r.runtime.callWatch('watch.journal.counts', { folderId: 'folder-1' });
    expect(counts).toMatchObject({ byOutcome: { captured: 1, baseline: 1, skipped: 1, gone: 1, failed: 0 }, workDevice: true });
    expect(await r.runtime.callWatch('watch.journal.lookup', { folderId: 'folder-2', paths: ['b.md'] })).toEqual([]);
    expect(await r.runtime.callWatch('watch.journal.forget', { folderId: 'folder-1', path: 'b.md' })).toEqual({ removed: 1 });
    expect(await r.runtime.callWatch('watch.journal.forget', { folderId: 'folder-1' })).toEqual({ removed: 3 });
  });

  it('parses strictly: unknown fields, a relative absPath, a `..` path and a bad outcome are refused before anything is written', async () => {
    const r = await rig();
    const body = Buffer.from('x');
    const abs = write(r.src, 'x.bin', body);
    await expect(r.runtime.callWatch('watch.capture', { ...fileParams(abs, body), extra: 1 })).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(r.runtime.callWatch('watch.capture', fileParams('x.bin', body))).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(r.runtime.callWatch('watch.capture', fileParams(abs, body, { relPath: '../x.bin' }))).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(r.runtime.callWatch('watch.capture', { ...fileParams(abs, body), kind: 'note' })).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(r.runtime.callWatch('watch.journal.record', { folderId: 'folder-1', entries: [{ path: 'a', size: 1, mtimeMs: 1, contentHash: null, outcome: 'weird', reason: null, capturedKey: null }] })).rejects.toMatchObject({ code: 'invalid-params' });
    expect(r.runtime.status().counts.locallySaved).toBe(0);
    expect(WATCH_CAPTURE_AGENT_METHODS).toEqual(['watch.capture', 'watch.journal.lookup', 'watch.journal.page', 'watch.journal.record', 'watch.journal.forget', 'watch.journal.counts']);
  });
});
