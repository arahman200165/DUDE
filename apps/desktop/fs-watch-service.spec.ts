import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  trusted: true,
  userData: '',
  packaged: true,
  openAtLogin: false,
  saved: [] as unknown[],
}));

vi.mock('electron', () => ({
  app: { getPath: () => mock.userData, get isPackaged() { return mock.packaged; }, getLoginItemSettings: () => ({ openAtLogin: mock.openAtLogin }) },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => { mock.handlers.set(channel, fn); } },
  BrowserWindow: { fromWebContents: () => (mock.trusted ? {} : null) },
  Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn() },
}));
vi.mock('./device-store/device-docs', () => ({ loadDoc: async (_k: string, _d: unknown, fallback: unknown) => fallback, saveDoc: async (_k: string, value: unknown) => { mock.saved.push(JSON.parse(JSON.stringify(value))); } }));
vi.mock('./fs-grants', () => ({
  isRootGranted: () => true, isRemembered: () => true, normalizeRoot: (p: string) => p, resolveInRoot: (root: string, rel: string) => join(root, rel), onRootForgotten: vi.fn(),
}));
vi.mock('./fs-mutation', () => ({ onPlanApplying: vi.fn() }));

import { registerFolderWatchHandlers, setCaptureServiceForTesting, setFoldersForTesting, stateSnapshot } from './fs-watch-service';
import type { CaptureService } from './watch-capture/capture-service';
import type { WatchedFolder } from '@dude-devtools/contracts/fs/watch-types';

const trustedEvent = { sender: { id: 5, isDestroyed: () => false, mainFrame: 'main' }, senderFrame: undefined };
let dir: string;
const calls: Array<[string, unknown[]]> = [];
const fakeService = {
  attach: (...a: unknown[]) => { calls.push(['attach', a]); }, detach: async (...a: unknown[]) => { calls.push(['detach', a]); }, notifyChange: () => undefined, rescan: () => undefined,
  has: () => false, stopAll: () => undefined,
  status: (folderId: string, enabled: boolean) => ({ folderId, enabled, phase: 'idle' }), freshStatus: async (folderId: string, enabled: boolean) => ({ folderId, enabled, phase: 'idle' }),
  preview: async (...a: unknown[]) => { calls.push(['preview', a]); return { token: 't' }; }, importExisting: async (...a: unknown[]) => { calls.push(['import', a]); return { submitted: 1 }; },
} as unknown as CaptureService;

const call = (channel: string, ...args: unknown[]): Promise<{ ok: boolean; error?: string; value?: any }> =>
  (mock.handlers.get(channel) as (event: unknown, ...a: unknown[]) => Promise<{ ok: boolean; error?: string; value?: any }>)(trustedEvent, ...args);

const folder = (over: Partial<WatchedFolder> = {}): WatchedFolder => ({ id: 'id-1', path: dir, label: 'Docs', enabled: true, notify: false, captureContent: false, exclude: [], addedAt: '2026-12-09T00:00:00Z', ...over });

beforeEach(() => {
  mock.trusted = true; mock.saved = []; mock.openAtLogin = false; mock.packaged = true; calls.length = 0;
  mock.userData = mkdtempSync(join(tmpdir(), 'dude-fsw-ud-'));
  dir ??= mkdtempSync(join(tmpdir(), 'dude-fsw-'));
  setFoldersForTesting([]);
  setCaptureServiceForTesting(fakeService);
  if (mock.handlers.size === 0) registerFolderWatchHandlers();
});
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

const CHANNELS = ['get', 'add', 'update', 'remove', 'setSettings', 'timeline', 'clearTimeline', 'clearContent', 'content', 'captureList', 'previewExisting', 'importExisting', 'captureStatus', 'suggestStartAtLogin'];

describe('sender checks', () => {
  it('registers every channel, and every one refuses a sender that is not a real app window', async () => {
    for (const name of CHANNELS) expect(mock.handlers.has(`dude:fswatch:${name}`), name).toBe(true);
    setFoldersForTesting([folder({ capture: { enabled: true, include: [], exclude: [], maxFileBytes: 5000 } })]);
    mock.trusted = false;
    for (const name of CHANNELS) {
      const result = await call(`dude:fswatch:${name}`, 'id-1', {}, 'x');
      expect(result, name).toEqual({ ok: false, error: 'Request rejected.' });
    }
    expect(calls).toEqual([]);
    expect(mock.saved).toEqual([]);
    expect(stateSnapshot().folders).toHaveLength(1);
  });

  it('refuses a child frame of a real window', async () => {
    const handler = mock.handlers.get('dude:fswatch:add') as (event: unknown, ...a: unknown[]) => Promise<{ ok: boolean; error?: string }>;
    const result = await handler({ sender: trustedEvent.sender, senderFrame: 'child' }, dir, {});
    expect(result).toEqual({ ok: false, error: 'Request rejected.' });
    expect(stateSnapshot().folders).toHaveLength(0);
  });
});

describe('add and update validate their payload', () => {
  it('refuses relative, missing, file and non-string paths and non-object payloads', async () => {
    writeFileSync(join(dir, 'file.txt'), 'x');
    for (const path of ['relative/dir', join(dir, 'missing'), join(dir, 'file.txt'), 5, null, `${dir}\0x`, '']) expect((await call('dude:fswatch:add', path, {})).ok, String(path)).toBe(false);
    for (const payload of ['text', 5, ['a']]) expect((await call('dude:fswatch:add', dir, payload)).ok, String(payload)).toBe(false);
    expect(stateSnapshot().folders).toHaveLength(0);
  });

  it('refuses bad capture settings and bad exclude globs', async () => {
    for (const capture of [{ enabled: 'yes' }, { include: ['../x'] }, { maxFileBytes: 3 }, { nope: true }, 'on']) expect((await call('dude:fswatch:add', dir, { capture })).ok, JSON.stringify(capture)).toBe(false);
    expect((await call('dude:fswatch:add', dir, { exclude: ['a/**'] })).ok).toBe(true);
    expect(stateSnapshot().folders).toHaveLength(1);
  });

  it('stores capture settings from the renderer but never main-owned facts', async () => {
    const result = await call('dude:fswatch:add', dir, { label: 'Inbox', capture: { enabled: true, include: ['**/*.md'] }, captureBaselineAt: 'forged', captureLastScanAt: 'forged' });
    expect(result.ok).toBe(true);
    const saved = (mock.saved.at(-1) as { folders: WatchedFolder[] }).folders[0];
    expect(saved.capture).toEqual({ enabled: true, include: ['**/*.md'], exclude: [], maxFileBytes: 1024 ** 3 });
    expect(saved.captureBaselineAt).toBeUndefined();
    expect(saved.captureLastScanAt).toBeUndefined();
  });

  it('update turns capture off (journal forgotten, facts cleared), and a glob change asks for a new baseline', async () => {
    const on = { enabled: true, include: [] as string[], exclude: [] as string[], maxFileBytes: 5000 };
    setFoldersForTesting([folder({ capture: on, captureBaselineAt: '2026-12-01T00:00:00Z', captureLastScanAt: '2026-12-02T00:00:00Z' })]);
    expect((await call('dude:fswatch:update', 'id-1', { capture: { include: ['*.pdf'] } })).ok).toBe(true);
    let saved = (mock.saved.at(-1) as { folders: WatchedFolder[] }).folders[0];
    expect(saved.capture?.include).toEqual(['*.pdf']);
    expect(saved.captureBaselineAt).toBeUndefined();
    setFoldersForTesting([folder({ capture: on, captureBaselineAt: '2026-12-01T00:00:00Z', captureLastScanAt: '2026-12-02T00:00:00Z' })]);
    expect((await call('dude:fswatch:update', 'id-1', { capture: { maxFileBytes: 9000 } })).ok).toBe(true);
    saved = (mock.saved.at(-1) as { folders: WatchedFolder[] }).folders[0];
    expect(saved.captureBaselineAt).toBe('2026-12-01T00:00:00Z');
    expect((await call('dude:fswatch:update', 'id-1', { capture: { enabled: false } })).ok).toBe(true);
    saved = (mock.saved.at(-1) as { folders: WatchedFolder[] }).folders[0];
    expect(saved.capture?.enabled).toBe(false);
    expect(saved.captureBaselineAt).toBeUndefined();
    expect(saved.captureLastScanAt).toBeUndefined();
    expect(calls.some(([name, a]) => name === 'detach' && (a[1] as { forget?: boolean }).forget === true)).toBe(true);
    expect((await call('dude:fswatch:update', 'nope', {})).ok).toBe(false);
    expect((await call('dude:fswatch:update', 'id-1', 'x')).ok).toBe(false);
  });

  it('remove forgets the folder journal', async () => {
    setFoldersForTesting([folder({ capture: { enabled: true, include: [], exclude: [], maxFileBytes: 5000 } })]);
    expect((await call('dude:fswatch:remove', 'id-1')).ok).toBe(true);
    expect(calls.some(([name, a]) => name === 'detach' && (a[1] as { forget?: boolean }).forget === true)).toBe(true);
    expect(stateSnapshot().folders).toHaveLength(0);
  });
});

describe('capture IPC', () => {
  it('previewExisting and importExisting need capture on, and pass the calling window as the owner', async () => {
    setFoldersForTesting([folder()]);
    expect((await call('dude:fswatch:previewExisting', 'id-1')).ok).toBe(false);
    expect((await call('dude:fswatch:importExisting', 'id-1', 'tok')).ok).toBe(false);
    setFoldersForTesting([folder({ capture: { enabled: true, include: [], exclude: [], maxFileBytes: 5000 } })]);
    expect((await call('dude:fswatch:previewExisting', 'id-1')).value).toEqual({ token: 't' });
    expect((await call('dude:fswatch:importExisting', 'id-1', 'tok')).value).toEqual({ submitted: 1 });
    expect(calls.find(([n]) => n === 'preview')?.[1][1]).toBe(5);
    expect(calls.find(([n]) => n === 'import')?.[1].slice(1)).toEqual([5, 'tok']);
    expect((await call('dude:fswatch:previewExisting', 'unknown')).ok).toBe(false);
  });

  it('captureList and captureStatus return statuses; suggestStartAtLogin follows the login setting', async () => {
    setFoldersForTesting([folder({ capture: { enabled: true, include: [], exclude: [], maxFileBytes: 5000 } })]);
    expect((await call('dude:fswatch:captureList')).value[0].captureStatus).toMatchObject({ folderId: 'id-1', enabled: true });
    expect((await call('dude:fswatch:captureStatus', 'id-1')).value).toMatchObject({ folderId: 'id-1' });
    expect((await call('dude:fswatch:suggestStartAtLogin')).value).toEqual({ supported: true, enabled: false, suggest: true });
    mock.openAtLogin = true;
    expect((await call('dude:fswatch:suggestStartAtLogin')).value).toEqual({ supported: true, enabled: true, suggest: false });
    mock.packaged = false;
    expect((await call('dude:fswatch:suggestStartAtLogin')).value).toEqual({ supported: false, enabled: false, suggest: false });
    setFoldersForTesting([folder()]);
    mock.packaged = true; mock.openAtLogin = false;
    expect((await call('dude:fswatch:suggestStartAtLogin')).value.suggest).toBe(false);
  });
});
