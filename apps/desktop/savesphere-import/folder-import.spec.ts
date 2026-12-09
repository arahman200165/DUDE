import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemFs } from '../watch-capture/capture-test-kit';
import { CAPTURE_FS_VERBS } from '../watch-capture/capture-fs';
import { FOLDER_IMPORT_MAX_FILE_BYTES, FOLDER_IMPORT_SOURCE_KIND, FolderImportError, createFolderImport, scanFolder } from './folder-import';
import type { FolderImportAgent } from './folder-import';

const ROOT = process.platform === 'win32' ? 'C:\\notes\\vault' : '/notes/vault';

function setup(options: { granted?: boolean; agent?: FolderImportAgent } = {}) {
  const mem = createMemFs(ROOT);
  mem.add('readme.md', { text: '# Hello' });
  mem.add('journal/2026/day.md', { text: 'Dear diary', mtimeMs: Date.UTC(2026, 5, 1) });
  mem.add('journal/photo.png', { size: 2048, mtimeMs: 0 });
  mem.add('.git/config', { text: 'secret' });
  mem.add('node_modules/pkg/index.js', { text: 'x' });
  mem.add('big.bin', { size: FOLDER_IMPORT_MAX_FILE_BYTES + 1 });
  mem.add('link.md', { kind: 'link', size: 5 });
  const tmpDir = mkdtempSync(join(tmpdir(), 'dude-folder-import-spec-'));
  const staged: { path: string; fileName: string; sourceKind: string; entries?: Record<string, Uint8Array> }[] = [];
  const agent: FolderImportAgent = options.agent ?? {
    stage: vi.fn(async (params) => {
      staged.push({ ...params, entries: unzipSync(new Uint8Array(readFileSync(params.path))) });
      return { id: 'run_1', sourceKind: params.sourceKind, state: 'staged' };
    }),
  };
  let n = 0;
  const service = createFolderImport({ fs: mem.fs, agent, isGranted: () => options.granted ?? true, tmpDir, randomId: () => `id${++n}` });
  return { mem, agent, staged, tmpDir, service };
}

describe('scanFolder', () => {
  it('lists files breadth first, skipping hidden tool folders, links and files over the size cap, and follows no link', async () => {
    const { mem } = setup();
    const scan = await scanFolder(mem.fs, ROOT);
    expect(scan.files.map((f) => f.rel)).toEqual(['readme.md', 'journal/photo.png', 'journal/2026/day.md']);
    expect(scan.skippedTooLarge).toBe(1);
    expect(scan.skippedOther).toBe(3);
    expect(scan.truncated).toBe(false);
  });

  it('refuses an unreadable root with a closed code', async () => {
    const mem = createMemFs(ROOT);
    mem.hooks.rootDown = true;
    await expect(scanFolder(mem.fs, ROOT)).rejects.toMatchObject({ code: 'folder-unreadable' });
  });
});

describe('folder import', () => {
  beforeEach(() => { vi.useRealTimers(); });

  it('reviews a granted folder: counts, a few relative paths as data and the consequence class, sending nothing', async () => {
    const { service, agent, tmpDir } = setup();
    const review = await service.preview(1, ROOT);
    expect(review).toMatchObject({ files: 3, noteFiles: 2, skippedTooLarge: 1, truncated: false, consequence: 'remote-write', folderName: 'vault' });
    expect(review.samples).toEqual(['readme.md', 'journal/photo.png', 'journal/2026/day.md']);
    expect(agent.stage).not.toHaveBeenCalled();
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it('refuses a folder that was not picked, a non-string path and an empty folder', async () => {
    await expect(setup({ granted: false }).service.preview(1, ROOT)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(setup().service.preview(1, 42)).rejects.toMatchObject({ code: 'bad-request' });
    const empty = createFolderImport({ fs: createMemFs(ROOT).fs, agent: { stage: vi.fn() }, isGranted: () => true, tmpDir: tmpdir() });
    await expect(empty.preview(1, ROOT)).rejects.toMatchObject({ code: 'empty' });
  });

  it('zips exactly the reviewed files, stages a folder-markdown run once and removes its temporary archive', async () => {
    const { service, agent, staged, tmpDir } = setup();
    const { token } = await service.preview(1, ROOT);
    const result = await service.start(1, token);
    expect(result).toEqual({ runId: 'run_1', sourceKind: FOLDER_IMPORT_SOURCE_KIND, state: 'staged', files: 3, bytes: 7 + 10 + 2048, skipped: 4 });
    expect(agent.stage).toHaveBeenCalledTimes(1);
    expect(staged[0]).toMatchObject({ fileName: 'vault.zip', sourceKind: 'folder-markdown' });
    expect(staged[0]!.path.endsWith('.zip')).toBe(true);
    expect(Object.keys(staged[0]!.entries!).sort()).toEqual(['journal/2026/day.md', 'journal/photo.png', 'readme.md']);
    expect(new TextDecoder().decode(staged[0]!.entries!['readme.md'])).toBe('# Hello');
    expect(existsSync(staged[0]!.path)).toBe(false);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it('removes the temporary archive and answers a closed code when the Agent fails, with no path or Hub text in the message', async () => {
    const failing: FolderImportAgent = { stage: vi.fn(async () => { throw Object.assign(new Error('C:\\secret\\path leaked'), { code: 'owner-not-signed-in' }); }) };
    const { service, tmpDir } = setup({ agent: failing });
    const { token } = await service.preview(1, ROOT);
    const error = await service.start(1, token).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FolderImportError);
    expect((error as FolderImportError).code).toBe('owner-not-signed-in');
    expect((error as FolderImportError).message).not.toContain('secret');
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it.each([
    ['hub-conflict', 'hub-refused'],
    ['not-enrolled', 'not-enrolled'],
    ['owner-session-expired', 'owner-session-expired'],
    ['file-unreadable', 'archive-failed'],
    ['something-else', 'hub-unreachable'],
  ])('maps the Agent code %s to %s', async (agentCode, expected) => {
    const { service } = setup({ agent: { stage: async () => { throw Object.assign(new Error('x'), { code: agentCode }); } } });
    const { token } = await service.preview(1, ROOT);
    await expect(service.start(1, token)).rejects.toMatchObject({ code: expected });
  });

  it('skips a file that changed size since the review and still sends the rest', async () => {
    const { service, mem, staged } = setup();
    const { token } = await service.preview(1, ROOT);
    mem.edit('readme.md', { text: 'now it is longer than before', mtimeMs: 5 });
    const result = await service.start(1, token);
    expect(result.files).toBe(2);
    expect(Object.keys(staged[0]!.entries!)).not.toContain('readme.md');
  });

  it('is read-only on the source: the folder facade has only the three read verbs, and the files are unchanged afterwards', async () => {
    const { mem } = setup();
    expect(Object.keys(mem.fs).sort()).toEqual([...CAPTURE_FS_VERBS].sort());
    const used = new Set<string>();
    const spy = new Proxy(mem.fs, { get: (target, key: string) => { used.add(key); return (target as never)[key]; } });
    const guarded = createFolderImport({ fs: spy, agent: { stage: async (p) => ({ id: 'r', sourceKind: p.sourceKind, state: 'staged' }) }, isGranted: () => true, tmpDir: tmpdir() });
    const { token } = await guarded.preview(1, ROOT);
    await guarded.start(1, token);
    expect([...used].every((verb) => ['readdir', 'lstat', 'readFile'].includes(verb))).toBe(true);
    expect(mem.stats.readFile).toBeGreaterThan(0);
  });

  it('this file and the main-process source name no call that writes, moves or deletes inside the source folder', () => {
    const source = readFileSync(join(import.meta.dirname, 'folder-import.ts'), 'utf8');
    for (const verb of ['writeFile', 'appendFile', 'rename', 'unlink', 'rmdir', 'truncate', 'copyFile', 'mkdir', 'symlink', 'chmod', 'utimes']) expect(source).not.toMatch(new RegExp(`\\b${verb}\\b`));
    // The only write is the temporary archive (exclusive create) and its removal, both on a path built from `tmpDir`.
    expect(source.match(/createWriteStream\(/g)).toHaveLength(1);
    expect(source.match(/\.rm\(/g)).toHaveLength(1);
  });
});
