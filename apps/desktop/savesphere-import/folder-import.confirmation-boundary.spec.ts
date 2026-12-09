import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemFs } from '../watch-capture/capture-test-kit';
import { FOLDER_IMPORT_CONSEQUENCE_CLASS, FOLDER_IMPORT_TOKEN_TTL_MS, createFolderImport } from './folder-import';

/**
 * Destructive-Action Contract boundary for "Import a folder" (32-SS3, Milestone 913, ConsequenceClass remote-write): a review counts and sends nothing; only a confirmed, single-use, 60 second,
 * window-bound token that still matches the review sends (zips and uploads); the source folder is never touched.
 */
const ROOT = process.platform === 'win32' ? 'C:\\notes\\vault' : '/notes/vault';
const WINDOW = 7;
const OTHER_WINDOW = 8;

function setup() {
  const mem = createMemFs(ROOT);
  mem.add('a.md', { text: 'a' });
  mem.add('b.md', { text: 'b' });
  const tmpDir = mkdtempSync(join(tmpdir(), 'dude-folder-boundary-'));
  const stage = vi.fn(async (p: { sourceKind: string }) => ({ id: 'run_1', sourceKind: p.sourceKind, state: 'staged' }));
  let n = 0;
  const service = createFolderImport({ fs: mem.fs, agent: { stage }, isGranted: () => true, tmpDir, randomId: () => `id${++n}` });
  return { service, stage, tmpDir };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-09T10:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

describe('Import a folder confirmation boundary', () => {
  it('is a remote-write action', async () => {
    expect(FOLDER_IMPORT_CONSEQUENCE_CLASS).toBe('remote-write');
    expect((await setup().service.preview(WINDOW, ROOT)).consequence).toBe('remote-write');
  });

  it('a review sends nothing and writes nothing', async () => {
    const { service, stage, tmpDir } = setup();
    await service.preview(WINDOW, ROOT);
    await service.preview(WINDOW, ROOT);
    expect(stage).not.toHaveBeenCalled();
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it.each([undefined, null, '', 'guessed-token', 42])('refuses start without a real token (%s)', async (bad) => {
    const { service, stage } = setup();
    await service.preview(WINDOW, ROOT);
    await expect(service.start(WINDOW, bad)).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(stage).not.toHaveBeenCalled();
  });

  it('a token is single use: the second start is refused and nothing more is sent', async () => {
    const { service, stage } = setup();
    const { token } = await service.preview(WINDOW, ROOT);
    await service.start(WINDOW, token);
    await expect(service.start(WINDOW, token)).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(stage).toHaveBeenCalledTimes(1);
  });

  it('a token expires after 60 seconds', async () => {
    const { service, stage } = setup();
    const { token } = await service.preview(WINDOW, ROOT);
    vi.setSystemTime(Date.now() + FOLDER_IMPORT_TOKEN_TTL_MS + 1);
    await expect(service.start(WINDOW, token)).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(stage).not.toHaveBeenCalled();
  });

  it('a token is bound to the window that asked', async () => {
    const { service, stage } = setup();
    const { token } = await service.preview(WINDOW, ROOT);
    await expect(service.start(OTHER_WINDOW, token)).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(stage).not.toHaveBeenCalled();
  });

  it('a newer review replaces the older token', async () => {
    const { service, stage } = setup();
    const first = await service.preview(WINDOW, ROOT);
    const second = await service.preview(WINDOW, ROOT);
    await expect(service.start(WINDOW, first.token)).rejects.toMatchObject({ code: 'confirmation-required' });
    await service.start(WINDOW, second.token);
    expect(stage).toHaveBeenCalledTimes(1);
  });
});
