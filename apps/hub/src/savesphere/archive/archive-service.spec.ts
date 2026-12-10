import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { SAVESPHERE_ARCHIVE_KEY, SAVESPHERE_ARCHIVE_MAX_BYTES_DEFAULT, SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_DEFAULT, SaveSphereArchiveSettings } from '@dude-devtools/contracts/hub';
import { Value } from 'typebox/value';
import { BlobTooLargeError } from '../../blobs/blob-store.js';
import type { ResolveAll } from '../../net/safe-fetch/index.js';
import { PermanentJobError } from '../../queue/job-error.js';
import { JOB_KINDS } from '../../queue/job-kinds.js';
import { createDefaultJobHandlers } from '../../queue/handlers.js';
import type { EnqueueInput } from '../../queue/job-queue.js';
import { SaveSphereError } from '../context.js';
import { createLinkFetchService } from '../capture/link-fetch-service.js';
import { nextKey, openCaptureFixture } from '../capture/capture-fixture.js';
import type { CaptureFixture } from '../capture/capture-fixture.js';
import { OWNER } from '../notes-fixture.js';
import { OWNER_PRINCIPAL } from '../attachments-fixture.js';
import { fakeLauncher, writeFakeYtDlp } from './archive-fixture.js';
import type { FakeMode, FakeOptions } from './archive-fixture.js';
import type { Launcher } from './archive-runner.js';
import { ARCHIVE_BUSY_DELAY_MS, ARCHIVE_JOB_TIMEOUT_MS, ARCHIVE_KIND, ARCHIVE_MAX_ATTEMPTS, createArchiveService } from './archive-service.js';
import type { ArchiveDeps, ArchiveService } from './archive-service.js';

/** The archive job, its settings and the owner's request, over a real `savesphere.db`, the real blob store and a FAKE `yt-dlp` (see `archive-fixture.ts`). */
const roots: string[] = [];
const open: CaptureFixture[] = [];
const temp = (): string => { const dir = mkdtempSync(path.join(os.tmpdir(), 'ss3-archive-svc-')); roots.push(dir); return dir; };
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
afterEach(() => { while (open.length > 0) open.pop()!.close(); });

const PUBLIC: ResolveAll = async () => [{ address: '93.184.216.34', family: 4 }];
const YT = 'https://www.youtube.com/watch?v=abc123';
const VIMEO = 'https://vimeo.com/123456';
const caller = { actor: OWNER, principal: OWNER_PRINCIPAL };

interface Harness {
  fx: CaptureFixture;
  service: ArchiveService;
  queued: EnqueueInput[];
  stagingDir: string;
  /** Writes a fake and saves the settings pointing at it. */
  configure(mode: FakeMode, options?: FakeOptions & { enabled?: boolean; js?: boolean; ffmpeg?: boolean }): Promise<string>;
}

function start(extra: Partial<ArchiveDeps> = {}): Harness {
  const fx = openCaptureFixture();
  open.push(fx);
  const queued: EnqueueInput[] = [];
  const dir = temp();
  const stagingDir = path.join(dir, 'staging');
  const linkFetch = createLinkFetchService(fx.ctx, { items: fx.items, capture: fx.capture, enqueue: (input) => { queued.push(input); return { id: `j${queued.length}`, created: true }; } });
  const service = createArchiveService(fx.ctx, {
    attachments: fx.attachments, linkFetch, blobs: fx.blobs, stagingDir, launch: fakeLauncher, resolveAll: PUBLIC, pollMs: 100,
    enqueue: (input) => { queued.push(input); return { id: `j${queued.length}`, created: true }; }, ...extra,
  });
  const configure = async (mode: FakeMode, options: FakeOptions & { enabled?: boolean; js?: boolean; ffmpeg?: boolean } = {}): Promise<string> => {
    const script = writeFakeYtDlp(path.join(dir, `bin-${mode}`), mode, options);
    let ffmpeg: string | null = null;
    if (options.ffmpeg === true) { ffmpeg = path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'); writeFileSync(ffmpeg, 'x'); }
    await service.updateSettings({
      enabled: options.enabled ?? true, ytDlpPath: script, jsRuntimePath: options.js === false ? null : process.execPath, ffmpegPath: ffmpeg,
      maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, timeoutSeconds: 120,
    }, OWNER);
    return script;
  };
  return { fx, service, queued, stagingDir, configure };
}

const save = (h: Harness, url: string): string => h.fx.capture.capture({ idempotencyKey: nextKey(), channel: 'quick', url }, caller).result.itemId;
const stateOf = (h: Harness, itemId: string): { archive_state: string; archive_error: string | null } =>
  h.fx.rows<{ archive_state: string; archive_error: string | null }>('SELECT archive_state, archive_error FROM bookmarks WHERE item_id = ?', itemId)[0]!;
const audits = (h: Harness, name: string): Array<Record<string, unknown>> => h.fx.outbox().filter((row) => row.event === `savesphere.${name}`).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);
const archiveJobs = (h: Harness): EnqueueInput[] => h.queued.filter((job) => job.kind === ARCHIVE_KIND);
const staged = (h: Harness): string[] => (existsSync(h.stagingDir) ? readdirSync(h.stagingDir) : []);
const refusal = async (promise: Promise<unknown> | (() => unknown)): Promise<string> => {
  try { await (typeof promise === 'function' ? promise() : promise); } catch (error) { if (error instanceof SaveSphereError) return `${error.code}`; throw error; }
  return 'no-error';
};

describe('the settings', () => {
  it('defaults to off with no executables, the 2 GiB cap and the 30-minute limit', () => {
    const h = start();
    const settings = h.service.getSettings();
    expect(settings).toEqual({ enabled: false, ytDlpPath: null, ytDlpVersion: null, jsRuntimePath: null, ffmpegPath: null, maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_DEFAULT, timeoutSeconds: SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_DEFAULT, updatedAt: null });
    expect(Value.Check(SaveSphereArchiveSettings, settings)).toBe(true);
  });

  it('stores the paths, records the version yt-dlp answered, and audits flags and numbers but never a path', async () => {
    const h = start();
    const script = await h.configure('ok', { version: '2026.12.06', ffmpeg: true });
    const settings = h.service.getSettings();
    expect(settings).toMatchObject({ enabled: true, ytDlpPath: script, ytDlpVersion: '2026.12.06', jsRuntimePath: process.execPath, maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, timeoutSeconds: 120 });
    expect(settings.ffmpegPath).toMatch(/ffmpeg(\.exe)?$/);
    expect(Value.Check(SaveSphereArchiveSettings, settings)).toBe(true);
    const rows = h.fx.outbox().filter((row) => row.event === 'savesphere.settings-changed');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.payload_json)).toEqual({ setting: SAVESPHERE_ARCHIVE_KEY, enabled: true, ytDlp: true, jsRuntime: true, ffmpeg: true, maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, timeoutSeconds: 120, version: '2026.12.06' });
    expect(rows[0]!.payload_json).not.toContain(path.basename(script));
    expect(staged(h)).toEqual([]); // the version check's scratch directory is gone
  });

  it('refuses a path that is not an absolute path of an existing local file', async () => {
    const h = start();
    const real = writeFakeYtDlp(temp(), 'ok');
    const dir = temp();
    const body = (over: Record<string, unknown>): Record<string, unknown> => ({ enabled: false, ytDlpPath: real, jsRuntimePath: null, ffmpegPath: null, maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, timeoutSeconds: 120, ...over });
    const bad: Array<[string, Record<string, unknown>]> = [
      ['relative', body({ ytDlpPath: 'yt-dlp' })], ['dot-dot', body({ ytDlpPath: `${dir}${path.sep}..${path.sep}x.exe` })], ['missing', body({ ytDlpPath: path.join(dir, 'nope.exe') })],
      ['directory', body({ ytDlpPath: dir })], ['network', body({ ytDlpPath: '\\\\server\\share\\yt-dlp.exe' })], ['nul', body({ ytDlpPath: `${real}\0` })],
      ['runtime name', body({ jsRuntimePath: real })], ['ffmpeg name', body({ ffmpegPath: real })], ['no yt-dlp but enabled', body({ enabled: true, ytDlpPath: null })],
      ['range', body({ maxBytes: 1 })], ['not a boolean', body({ enabled: 'yes' })],
    ];
    for (const [label, input] of bad) expect(await refusal(h.service.updateSettings(input, OWNER)), label).toBe('invalid');
    expect(h.service.getSettings().ytDlpPath).toBeNull();
    expect(h.fx.outbox().filter((row) => row.event === 'savesphere.settings-changed')).toHaveLength(0);
  });

  it('refuses an executable that does not answer a YYYY.MM.DD version (a wrong file), and keeps the old settings', async () => {
    const h = start();
    const good = await h.configure('ok');
    const wrong = writeFakeYtDlp(temp(), 'ok', { version: 'hello' });
    expect(await refusal(h.service.updateSettings({ enabled: true, ytDlpPath: wrong, jsRuntimePath: null, ffmpegPath: null, maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, timeoutSeconds: 120 }, OWNER))).toBe('invalid');
    expect(h.service.getSettings().ytDlpPath).toBe(good);
    expect(staged(h)).toEqual([]);
  });

  it('turns off and clears the paths on request', async () => {
    const h = start();
    await h.configure('ok');
    const cleared = await h.service.updateSettings({ enabled: false, ytDlpPath: null, jsRuntimePath: null, ffmpegPath: null, maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, timeoutSeconds: 120 }, OWNER);
    expect(cleared).toMatchObject({ enabled: false, ytDlpPath: null, ytDlpVersion: null });
  });
});

describe('the owner\'s request', () => {
  it('queues the job of one bookmark and marks it pending', async () => {
    const h = start();
    await h.configure('ok');
    const id = save(h, YT);
    const answer = h.service.request(id, OWNER);
    expect(answer).toMatchObject({ itemId: id, archiveState: 'pending', archiveError: null });
    expect(archiveJobs(h)).toEqual([{ kind: ARCHIVE_KIND, payload: { itemId: id }, idempotencyKey: `${ARCHIVE_KIND}:${id}`, priority: 1, maxAttempts: ARCHIVE_MAX_ATTEMPTS }]);
    // asking again while it is pending queues the same job again (the queue de-duplicates on the key)
    h.service.request(id, OWNER);
    expect(archiveJobs(h)).toHaveLength(2);
    expect(new Set(archiveJobs(h).map((job) => job.idempotencyKey)).size).toBe(1);
  });

  it('records why it cannot run, at once, and audits the closed reason only', async () => {
    const h = start();
    const id = save(h, YT);
    expect(h.service.request(id, OWNER)).toMatchObject({ archiveState: 'refused', archiveError: 'disabled' });
    await h.configure('ok', { enabled: false });
    expect(h.service.request(id, OWNER)).toMatchObject({ archiveState: 'refused', archiveError: 'disabled' });
    await h.configure('ok', { js: false });
    expect(h.service.request(id, OWNER)).toMatchObject({ archiveState: 'refused', archiveError: 'needs-js-runtime' });
    expect(h.service.request(save(h, VIMEO), OWNER)).toMatchObject({ archiveState: 'pending' }); // Vimeo needs no runtime
    expect(h.service.request(save(h, 'https://example.com/not-a-video'), OWNER)).toMatchObject({ archiveState: 'refused', archiveError: 'host-not-allowed' });
    const svc2 = start();
    await svc2.configure('ok');
    const noExe = save(svc2, YT);
    svc2.fx.db.prepare("UPDATE settings SET value = json_set(value, '$.ytDlpPath', ?) WHERE key = ?").run(path.join(temp(), 'gone.exe'), SAVESPHERE_ARCHIVE_KEY);
    expect(svc2.service.request(noExe, OWNER)).toMatchObject({ archiveState: 'refused', archiveError: 'needs-yt-dlp' });
    const rows = audits(h, 'archive-refused');
    expect(rows.map((row) => row['reason'])).toEqual(['disabled', 'disabled', 'needs-js-runtime', 'host-not-allowed']);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(['itemId', 'reason']);
    expect(JSON.stringify(rows)).not.toMatch(/youtube|vimeo|example\.com/);
  });

  it('answers an archived bookmark unchanged, and 404 for an unknown, trashed or non-bookmark item', async () => {
    const h = start();
    await h.configure('ok');
    const id = save(h, YT);
    h.fx.db.prepare("UPDATE bookmarks SET archive_state = 'done' WHERE item_id = ?").run(id);
    const before = archiveJobs(h).length;
    expect(h.service.request(id, OWNER)).toMatchObject({ archiveState: 'done' });
    expect(archiveJobs(h)).toHaveLength(before);
    const note = h.fx.capture.capture({ idempotencyKey: nextKey(), channel: 'quick', text: 'a note' }, caller).result.itemId;
    const trashed = save(h, 'https://vimeo.com/999');
    h.fx.items.trash(trashed, OWNER);
    for (const missing of ['nope', note, trashed]) expect(await refusal(() => h.service.request(missing, OWNER)), missing).toBe('not-found');
  });

  it('records a failure and rethrows when the queue refuses the job', async () => {
    const h = start({ enqueue: () => { throw new Error('queue down'); } });
    await h.configure('ok');
    const id = save(h, YT);
    expect(() => h.service.request(id, OWNER)).toThrow('queue down');
    expect(stateOf(h, id)).toEqual({ archive_state: 'failed', archive_error: 'failed' });
  });

  it('NEVER starts by itself: a capture, a refetch and a sweep queue the page fetch, not an archive (no incidental triggering)', async () => {
    const h = start();
    await h.configure('ok');
    const linkFetch = createLinkFetchService(h.fx.ctx, { items: h.fx.items, capture: h.fx.capture, enqueue: (input) => { h.queued.push(input); return { id: 'j', created: true }; } });
    const id = save(h, YT);
    linkFetch.refetch(id, OWNER);
    linkFetch.sweep();
    expect(h.queued.length).toBeGreaterThan(0);
    expect(archiveJobs(h)).toHaveLength(0);
    expect(stateOf(h, id)).toEqual({ archive_state: 'none', archive_error: null });
    expect(staged(h)).toEqual([]);
  });
});

describe('the job', () => {
  const run = (h: Harness, itemId: string, attempt = 1, signal?: AbortSignal) => h.service.run({ itemId }, attempt, signal);
  const request = (h: Harness, url = YT): string => { const id = save(h, url); h.service.request(id, OWNER); return id; };

  it('archives the file as the bookmark\'s `original`, named by its hash, with exit code 101 as success, and removes the staging directory', async () => {
    const h = start();
    await h.configure('ok101', { bytes: 4096 });
    const id = request(h);
    const result = await run(h, id);
    expect(result).toMatchObject({ summary: 'Archived the original.', data: { state: 'done', size: 4096 } });
    expect(stateOf(h, id)).toEqual({ archive_state: 'done', archive_error: null });
    const sha = createHash('sha256').update(Buffer.alloc(4096, 1)).digest('hex');
    const attachments = h.fx.attachments.list(id);
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ role: 'original', sha256: sha, size: 4096, name: `archive-${sha.slice(0, 16)}.mp4`, mediaType: 'video/mp4', trashedAt: null });
    expect(await h.fx.blobs.has(sha)).toBe(true);
    expect(h.fx.rows("SELECT owner_kind, owner_id FROM blob_refs WHERE blob_sha256 = ?", sha)).toEqual([{ owner_kind: 'attachment', owner_id: attachments[0]!.id }]);
    expect(staged(h)).toEqual([]);
    const completed = audits(h, 'archive-completed');
    expect(completed).toEqual([{ itemId: id, size: 4096 }]);
    // a second request of a done item changes nothing
    expect(h.service.request(id, OWNER)).toMatchObject({ archiveState: 'done' });
    expect(h.fx.attachments.list(id)).toHaveLength(1);
  });

  it('keeps only a closed list of extensions and never trusts the name yt-dlp chose', async () => {
    const h = start();
    await h.configure('ok', { ext: 'weird' });
    const id = request(h);
    await run(h, id);
    const [attachment] = h.fx.attachments.list(id);
    expect(attachment).toMatchObject({ mediaType: 'application/octet-stream', role: 'original' });
    expect(attachment!.name).toMatch(/^archive-[0-9a-f]{16}\.bin$/);
  });

  it('records the closed code of what went wrong, removes the staging directory on every one, and audits only a refusal', async () => {
    const cases: Array<[FakeMode, string, string]> = [
      ['signin', 'refused', 'needs-sign-in'], ['no-js-runtime', 'refused', 'needs-js-runtime'], ['unsupported', 'failed', 'unsupported'], ['fail', 'failed', 'failed'],
      ['nothing', 'failed', 'no-file'], ['partial-only', 'failed', 'no-file'],
    ];
    for (const [mode, state, code] of cases) {
      const h = start();
      await h.configure(mode);
      const id = request(h);
      const result = await run(h, id);
      expect([mode, stateOf(h, id)], mode).toEqual([mode, { archive_state: state, archive_error: code }]);
      expect(result.data, mode).toMatchObject({ state, code });
      expect(h.fx.attachments.list(id), mode).toHaveLength(0);
      expect(staged(h), mode).toEqual([]);
      expect(audits(h, 'archive-refused').length, mode).toBe(state === 'refused' ? 1 : 0);
      expect(audits(h, 'archive-completed'), mode).toEqual([]);
    }
  });

  it('kills a download that passes the size cap and records `too-large`, leaving nothing behind', async () => {
    const h = start();
    await h.configure('flood');
    const id = request(h);
    const result = await run(h, id);
    expect(result.data).toMatchObject({ state: 'failed', code: 'too-large' });
    expect(stateOf(h, id)).toEqual({ archive_state: 'failed', archive_error: 'too-large' });
    expect(staged(h)).toEqual([]);
    expect(h.fx.attachments.list(id)).toHaveLength(0);
  }, 30_000);

  it('refuses at run time when the settings changed after the request', async () => {
    const h = start();
    await h.configure('ok');
    const id = request(h);
    await h.configure('ok', { enabled: false });
    expect((await run(h, id)).data).toMatchObject({ state: 'refused', code: 'disabled' });
    expect(stateOf(h, id)).toEqual({ archive_state: 'refused', archive_error: 'disabled' });
    expect(staged(h)).toEqual([]);
  });

  it('refuses an entry host that resolves to a private address, audits the block by host name and spawns nothing', async () => {
    const h = start({ resolveAll: async () => [{ address: '10.0.0.8', family: 4 }] });
    await h.configure('ok');
    const id = request(h);
    expect((await run(h, id)).data).toMatchObject({ state: 'refused', code: 'address' });
    expect(stateOf(h, id)).toEqual({ archive_state: 'refused', archive_error: 'address' });
    expect(audits(h, 'fetch-blocked')).toEqual([{ itemId: id, reason: 'address', hop: 0, host: 'www.youtube.com' }]);
    expect(audits(h, 'archive-refused')).toEqual([{ itemId: id, reason: 'address' }]);
    expect(staged(h)).toEqual([]);
  });

  it('does nothing for an item that is gone, already processed, or has a bad payload', async () => {
    const h = start();
    await h.configure('ok');
    const done = request(h);
    await run(h, done);
    expect((await run(h, done)).data).toMatchObject({ state: 'done' });
    const trashed = request(h, VIMEO);
    h.fx.items.trash(trashed, OWNER);
    expect((await run(h, trashed)).data).toEqual({ state: 'gone' });
    expect((await run(h, 'unknown-item')).data).toEqual({ state: 'gone' });
    for (const bad of [null, 'x', [], {}, { itemId: 5 }, { itemId: '' }, { itemId: 'x'.repeat(65) }]) await expect(h.service.run(bad, 1)).rejects.toBeInstanceOf(PermanentJobError);
  });

  it('an abort (shutdown, lost lease or the job timeout) kills the process, removes the staging directory and throws so the queue retries; the item stays pending', async () => {
    const h = start();
    await h.configure('hang');
    const id = request(h);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 800);
    await expect(run(h, id, 1, controller.signal)).rejects.toThrow('interrupted');
    expect(stateOf(h, id)).toEqual({ archive_state: 'pending', archive_error: null });
    expect(staged(h)).toEqual([]);
  }, 20_000);

  it('runs one archive at a time: a second job queues itself 30 seconds later, with its own idempotency key, and gives up after four hours of waiting', async () => {
    const h = start();
    await h.configure('flood');
    const first = request(h);
    const second = request(h, VIMEO);
    const running = run(h, first);
    const deferred = await run(h, second);
    expect(deferred).toMatchObject({ data: { state: 'deferred' } });
    const waits = archiveJobs(h).filter((job) => (job.payload as { wait?: number }).wait !== undefined);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ payload: { itemId: second, wait: 1 }, idempotencyKey: `${ARCHIVE_KIND}:${second}:wait1`, priority: 0 });
    expect(waits[0]!.runAfter).toBe(h.fx.now() + ARCHIVE_BUSY_DELAY_MS);
    expect(stateOf(h, second).archive_state).toBe('pending');
    const exhausted = await h.service.run({ itemId: second, wait: 480 }, 1);
    expect(exhausted.data).toMatchObject({ state: 'failed', code: 'failed' });
    await running;
    // the slot is free again
    const afterwards = request(h, 'https://vimeo.com/777');
    expect(await h.service.run({ itemId: afterwards }, 1).then((r) => r.data?.['state'])).toBeDefined();
  }, 40_000);

  it('removes the staging directory and records `too-large` when the blob store refuses the size; a store error retries once, then records `failed`', async () => {
    const tooLarge = start({ blobs: { put: async () => { throw new BlobTooLargeError(); } } });
    await tooLarge.configure('ok');
    const a = request(tooLarge);
    expect((await run(tooLarge, a)).data).toMatchObject({ state: 'failed', code: 'too-large' });
    expect(staged(tooLarge)).toEqual([]);

    const broken = start({ blobs: { put: async () => { throw new Error('disk full'); } } });
    await broken.configure('ok');
    const b = request(broken);
    await expect(run(broken, b, 1)).rejects.toThrow('disk full');
    expect(stateOf(broken, b).archive_state).toBe('pending');
    expect((await run(broken, b, ARCHIVE_MAX_ATTEMPTS)).data).toMatchObject({ state: 'failed', code: 'failed' });
    expect(stateOf(broken, b)).toEqual({ archive_state: 'failed', archive_error: 'failed' });
    expect(staged(broken)).toEqual([]);
  });

  it('stores nothing when the bookmark was trashed while the download ran, and still cleans up', async () => {
    let target = '';
    const launch: Launcher = (script, args) => { if (!args.includes('--version')) h.fx.items.trash(target, OWNER); return fakeLauncher(script, args); };
    const h = start({ launch });
    await h.configure('ok');
    target = request(h);
    expect((await run(h, target)).data).toEqual({ state: 'gone' });
    expect(h.fx.attachments.list(target, { trashed: 'any' })).toHaveLength(0);
    expect(staged(h)).toEqual([]);
  });

  it('removes the leftovers of a crashed run at start-up and nothing else', async () => {
    const h = start();
    mkdirSync(path.join(h.stagingDir, 'job-abc', 'out'), { recursive: true });
    writeFileSync(path.join(h.stagingDir, 'job-abc', 'out', 'video.mp4'), 'x');
    mkdirSync(path.join(h.stagingDir, 'version-xyz'), { recursive: true });
    mkdirSync(path.join(h.stagingDir, 'keep-me'), { recursive: true });
    expect(await h.service.recover()).toBe(2);
    expect(staged(h)).toEqual(['keep-me']);
    expect(await start().service.recover()).toBe(0);
  });
});

describe('the queue entry', () => {
  it('is a closed job kind with an inline handler whose timeout covers the longest owner-set limit', async () => {
    expect(JOB_KINDS).toContain('capture.archive-original');
    expect(ARCHIVE_KIND).toBe('capture.archive-original');
    const h = start();
    await h.configure('ok');
    const handlers = createDefaultJobHandlers({ db: h.fx.db, blobs: h.fx.blobs as never, archive: () => h.service });
    const handler = handlers[ARCHIVE_KIND]!;
    expect(handler).toMatchObject({ isolation: 'inline', timeoutMs: ARCHIVE_JOB_TIMEOUT_MS, maxAttempts: ARCHIVE_MAX_ATTEMPTS });
    expect(ARCHIVE_JOB_TIMEOUT_MS).toBeGreaterThan(2 * 60 * 60 * 1000);
    if (handler.isolation !== 'inline') throw new Error('expected inline');
    const id = save(h, YT);
    h.service.request(id, OWNER);
    const ctx = { job: { id: 'j1', kind: ARCHIVE_KIND, payload: { itemId: id }, attempt: 1 }, signal: new AbortController().signal, progress: () => undefined };
    expect((await handler.run(ctx)).data).toMatchObject({ state: 'done' });
    const unbound = createDefaultJobHandlers({ db: h.fx.db, blobs: h.fx.blobs as never })[ARCHIVE_KIND]!;
    if (unbound.isolation !== 'inline') throw new Error('expected inline');
    expect((await unbound.run(ctx)).summary).toContain('not set up');
  });
});
