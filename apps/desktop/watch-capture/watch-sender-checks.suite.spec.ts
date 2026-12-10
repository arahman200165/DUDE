import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The sender-check fix of Milestone 910, as a suite (32-SS3, Milestone 911, PD-194): EVERY `dude:fswatch:*` channel the main process registers refuses an untrusted sender, whatever the
 * channel's arguments are, and does nothing. The channel list is not written here: it is read from the source (`handle('dude:fswatch:...'`), so a channel added later without the wrapper
 * (a bare `ipcMain.handle`) or one the preload exposes but main never registered fails this suite. `fs-watch-service.spec.ts` keeps the per-channel behaviour specs.
 */
const mock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  windowFor: 'trusted' as 'trusted' | 'none',
  userData: '',
  saved: [] as unknown[],
}));

vi.mock('electron', () => ({
  app: { getPath: () => mock.userData, get isPackaged() { return true; }, getLoginItemSettings: () => ({ openAtLogin: false }) },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => { mock.handlers.set(channel, fn); } },
  BrowserWindow: { fromWebContents: () => (mock.windowFor === 'trusted' ? {} : null) },
  Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn() },
}));
vi.mock('../device-store/device-docs', () => ({ loadDoc: async (_k: string, _d: unknown, fallback: unknown) => fallback, saveDoc: async (_k: string, value: unknown) => { mock.saved.push(JSON.parse(JSON.stringify(value))); } }));
vi.mock('../fs-grants', () => ({ isRootGranted: () => true, isRemembered: () => true, normalizeRoot: (p: string) => p, resolveInRoot: (root: string, rel: string) => join(root, rel), onRootForgotten: vi.fn() }));
vi.mock('../fs-mutation', () => ({ onPlanApplying: vi.fn() }));

import { registerFolderWatchHandlers, setCaptureServiceForTesting, setFoldersForTesting, stateSnapshot } from '../fs-watch-service';
import type { CaptureService } from './capture-service';
import type { WatchedFolder } from '@dude-devtools/contracts/fs/watch-types';

const here = (name: string): string => join(import.meta.dirname, '..', name);
const sourceChannels = (file: string, pattern: RegExp): string[] => [...new Set([...readFileSync(here(file), 'utf8').matchAll(pattern)].map((m) => m[1]!))].sort();

const REQUEST_CHANNELS = sourceChannels('fs-watch-service.ts', /handle\('(dude:fswatch:[A-Za-z]+)'/g);
const BARE_CHANNELS = sourceChannels('fs-watch-service.ts', /ipcMain\.handle\('(dude:fswatch:[A-Za-z]+)'/g);
const PRELOAD_INVOKES = sourceChannels('preload.ts', /ipcRenderer\.invoke\('(dude:fswatch:[A-Za-z]+)'/g);

let dir: string;
const calls: string[] = [];
const spy = (name: string) => (..._args: unknown[]) => { calls.push(name); };
const fakeService = {
  attach: spy('attach'), detach: async () => { calls.push('detach'); }, notifyChange: spy('notifyChange'), rescan: spy('rescan'), has: () => false, stopAll: spy('stopAll'),
  status: (folderId: string, enabled: boolean) => ({ folderId, enabled, phase: 'idle' }), freshStatus: async (folderId: string, enabled: boolean) => ({ folderId, enabled, phase: 'idle' }),
  preview: async () => { calls.push('preview'); return { token: 't' }; }, importExisting: async () => { calls.push('importExisting'); return { submitted: 1 }; },
} as unknown as CaptureService;

const folder = (): WatchedFolder => ({ id: 'id-1', path: dir, label: 'Docs', enabled: true, notify: false, captureContent: false, exclude: [], addedAt: '2026-12-09T00:00:00Z', capture: { enabled: true, include: [], exclude: [], maxFileBytes: 5000 } });
const REJECTED = { ok: false, error: 'Request rejected.' };
const trusted = { sender: { id: 5, isDestroyed: () => false, mainFrame: 'main' }, senderFrame: undefined };

beforeEach(() => {
  mock.windowFor = 'trusted'; mock.saved = []; calls.length = 0;
  mock.userData = mkdtempSync(join(tmpdir(), 'dude-fsw-suite-ud-'));
  dir ??= mkdtempSync(join(tmpdir(), 'dude-fsw-suite-'));
  setFoldersForTesting([folder()]);
  setCaptureServiceForTesting(fakeService);
  if (mock.handlers.size === 0) registerFolderWatchHandlers();
});
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

/** Payloads a hostile page could send on a channel: nothing, a valid-looking id and settings, and a path that exists. */
const payloads = (): unknown[][] => [[], ['id-1'], ['id-1', { capture: { enabled: false } }, 'x'], [dir, { capture: { enabled: true } }], ['id-1', 'a'.repeat(64)]];

describe('every dude:fswatch channel refuses an untrusted sender', () => {
  it('reads its channel list from the source: there are request channels, every one goes through the wrapper, and the preload exposes exactly those that main registers', () => {
    expect(REQUEST_CHANNELS.length).toBeGreaterThanOrEqual(14);
    expect(BARE_CHANNELS, 'a channel registered without the sender-check wrapper').toEqual([]);
    expect(PRELOAD_INVOKES).toEqual(REQUEST_CHANNELS);
    for (const channel of REQUEST_CHANNELS) expect(mock.handlers.has(channel), channel).toBe(true);
    expect([...mock.handlers.keys()].filter((c) => c.startsWith('dude:fswatch:')).sort()).toEqual(REQUEST_CHANNELS);
  });

  it.each([
    ['a sender with no window (a webview, a service worker)', () => { mock.windowFor = 'none'; return trusted; }],
    ['a destroyed sender', () => ({ sender: { id: 5, isDestroyed: () => true, mainFrame: 'main' }, senderFrame: undefined })],
    ['a child frame of a real window', () => ({ sender: trusted.sender, senderFrame: 'child' })],
    ['an event with no sender', () => ({ sender: undefined, senderFrame: undefined })],
  ])('%s: every channel answers a rejection, with every payload, and nothing is called, saved or changed', async (_label, makeEvent) => {
    setFoldersForTesting([folder()]);
    const event = makeEvent();
    for (const channel of REQUEST_CHANNELS) {
      for (const args of payloads()) expect(await mock.handlers.get(channel)!(event, ...args), `${channel} ${JSON.stringify(args)}`).toEqual(REJECTED);
    }
    expect(calls).toEqual([]);
    expect(mock.saved).toEqual([]);
    expect(stateSnapshot().folders).toHaveLength(1);
    expect(stateSnapshot().folders[0]!.capture).toEqual({ enabled: true, include: [], exclude: [], maxFileBytes: 5000 });
  });

  it('the trusted window still works on the same channels (the refusal is the sender check, not a broken handler)', async () => {
    const result = (await mock.handlers.get('dude:fswatch:previewExisting')!(trusted, 'id-1')) as { ok: boolean; value?: { token: string } };
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['preview']);
    expect(((await mock.handlers.get('dude:fswatch:get')!(trusted)) as { ok: boolean }).ok).toBe(true);
  });
});
