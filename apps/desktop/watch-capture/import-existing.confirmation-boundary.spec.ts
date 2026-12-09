import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCaptureEngine } from './capture-engine';
import type { CaptureFolderRef } from './capture-engine';
import { createCaptureService, IMPORT_EXISTING_CONSEQUENCE_CLASS, IMPORT_TOKEN_TTL_MS } from './capture-service';
import { createFakePort, createMemFs } from './capture-test-kit';

/**
 * Destructive-Action Contract boundary for "Import existing files" (32-SS3, Milestone 910 part A, ConsequenceClass remote-write): a preview counts and sends nothing; only a
 * confirmed, single-use, 60 second, window-bound token whose preview still matches the folder's capture settings sends. It never touches the source files.
 */

const ROOT = process.platform === 'win32' ? 'C:\\watch\\inbox' : '/watch/inbox';
const WINDOW = 7;
const OTHER_WINDOW = 8;

async function flush(): Promise<void> { for (let i = 0; i < 30; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); }

async function setup() {
  const mem = createMemFs(ROOT);
  const fake = createFakePort();
  const engine = createCaptureEngine({ fs: mem.fs, port: fake.port, yieldNow: async () => undefined });
  const service = createCaptureService({ engine, port: fake.port, fs: mem.fs, persist: async () => undefined, onChange: () => undefined, setTimer: () => 0, clearTimer: () => undefined });
  mem.add('one.md', { text: 'one' });
  mem.add('two.pdf', { size: 400 });
  let ref: CaptureFolderRef = { id: 'f1', root: ROOT, settings: { enabled: true, include: [], exclude: [], maxFileBytes: 1_000_000 } };
  service.attach(ref, { baselineDone: false });
  await flush();
  return { mem, fake, service, get ref() { return ref; }, setRef(next: CaptureFolderRef) { ref = next; } };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-09T10:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

describe('Import existing files confirmation boundary', () => {
  it('is a remote-write action', async () => {
    expect(IMPORT_EXISTING_CONSEQUENCE_CLASS).toBe('remote-write');
    const t = await setup();
    expect((await t.service.preview(t.ref, WINDOW)).consequence).toBe('remote-write');
  });

  it('the preview sends nothing, changes no journal row and reads no file', async () => {
    const t = await setup();
    const rows = JSON.stringify([...t.fake.journal]);
    const reads = t.mem.stats.readFile + t.mem.stats.hashFile;
    const preview = await t.service.preview(t.ref, WINDOW);
    expect(preview).toMatchObject({ files: 2, noteFiles: 1, bytes: 403 });
    expect(t.fake.captures).toHaveLength(0);
    expect(JSON.stringify([...t.fake.journal])).toBe(rows);
    expect(t.mem.stats.readFile + t.mem.stats.hashFile).toBe(reads);
  });

  it('refuses without a token, with a wrong token, and sends nothing', async () => {
    const t = await setup();
    await t.service.preview(t.ref, WINDOW);
    for (const token of [undefined, null, 5, '', 'not-a-token']) await expect(t.service.importExisting(t.ref, WINDOW, token)).rejects.toThrow();
    expect(t.fake.captures).toHaveLength(0);
  });

  it('a token is bound to the window that asked for the preview', async () => {
    const t = await setup();
    const preview = await t.service.preview(t.ref, WINDOW);
    await expect(t.service.importExisting(t.ref, OTHER_WINDOW, preview.token)).rejects.toThrow();
    expect(t.fake.captures).toHaveLength(0);
    // the failed attempt used the token up
    await expect(t.service.importExisting(t.ref, WINDOW, preview.token)).rejects.toThrow();
  });

  it('a confirmed token sends exactly the previewed files and is single use', async () => {
    const t = await setup();
    const preview = await t.service.preview(t.ref, WINDOW);
    const result = await t.service.importExisting(t.ref, WINDOW, preview.token);
    expect(result).toMatchObject({ folderId: 'f1', submitted: 2, failed: 0 });
    expect(t.fake.captures.map((c) => c.relPath).sort()).toEqual(['one.md', 'two.pdf']);
    await expect(t.service.importExisting(t.ref, WINDOW, preview.token)).rejects.toThrow();
    expect(t.fake.captures).toHaveLength(2);
  });

  it('a token expires after 60 seconds', async () => {
    const t = await setup();
    const preview = await t.service.preview(t.ref, WINDOW);
    expect(IMPORT_TOKEN_TTL_MS).toBe(60_000);
    vi.setSystemTime(new Date('2026-12-09T10:01:01Z'));
    await expect(t.service.importExisting(t.ref, WINDOW, preview.token)).rejects.toThrow();
    expect(t.fake.captures).toHaveLength(0);
  });

  it('a preview that no longer matches the capture settings is refused', async () => {
    const t = await setup();
    const preview = await t.service.preview(t.ref, WINDOW);
    t.setRef({ ...t.ref, settings: { ...t.ref.settings, include: ['**/*.md'] } });
    await expect(t.service.importExisting(t.ref, WINDOW, preview.token)).rejects.toThrow(/Preview again/);
    expect(t.fake.captures).toHaveLength(0);
  });

  it('a new preview replaces the old one, whose token stops working', async () => {
    const t = await setup();
    const first = await t.service.preview(t.ref, WINDOW);
    const second = await t.service.preview(t.ref, WINDOW);
    await expect(t.service.importExisting(t.ref, WINDOW, first.token)).rejects.toThrow();
    expect(t.fake.captures).toHaveLength(0);
    await expect(t.service.importExisting(t.ref, WINDOW, second.token)).resolves.toMatchObject({ submitted: 2 });
  });

  it('is refused for a folder whose capture is not running', async () => {
    const t = await setup();
    await t.service.detach('f1');
    await expect(t.service.preview(t.ref, WINDOW)).rejects.toThrow();
    await expect(t.service.importExisting(t.ref, WINDOW, 'x')).rejects.toThrow();
  });
});
