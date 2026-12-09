import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The sender check and argument validation of the folder-import channels (32-SS3, Milestone 913): an untrusted sender is refused whatever the arguments are and nothing runs; a trusted one must send
 * exactly one argument; the preload exposes exactly the registered channels; and the Agent method the upload uses has no renderer channel at all (it is main-only).
 */
const mock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  windowFor: 'trusted' as 'trusted' | 'none',
  calls: [] as string[],
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => { mock.handlers.set(channel, fn); } },
  BrowserWindow: { fromWebContents: () => (mock.windowFor === 'trusted' ? {} : null) },
}));
vi.mock('../fs-grants', () => ({ isRootGranted: (p: unknown) => { mock.calls.push('granted'); return typeof p === 'string' && p.startsWith('/picked'); } }));
vi.mock('../device-store/store-client', () => ({ getDeviceStoreHost: () => null }));
vi.mock('../watch-capture/capture-fs', () => ({
  createNodeCaptureFs: () => ({
    readdir: async () => { mock.calls.push('readdir'); return [{ name: 'a.md', kind: 'file' }]; },
    lstat: async () => ({ size: 3, mtimeMs: 1, kind: 'file' }),
    readFile: async () => Buffer.from('abc'),
  }),
}));

import { FOLDER_IMPORT_CHANNELS, registerFolderImportHandlers } from './folder-import-bridge';

const trusted = { sender: { id: 5, isDestroyed: () => false, mainFrame: 'main' }, senderFrame: undefined };
const REJECTED = { ok: false, error: { code: 'forbidden', message: 'Not allowed.' } };
const read = (name: string): string => readFileSync(join(import.meta.dirname, '..', name), 'utf8');

beforeAll(() => { registerFolderImportHandlers(); });
beforeEach(() => { mock.windowFor = 'trusted'; mock.calls.length = 0; });

describe('folder import channels', () => {
  it('registers exactly the two channels', () => {
    expect([...mock.handlers.keys()].sort()).toEqual(Object.values(FOLDER_IMPORT_CHANNELS).sort());
  });

  it.each(Object.values(FOLDER_IMPORT_CHANNELS))('%s refuses a sender that is not an app window, whatever the arguments, and does nothing', async (channel) => {
    mock.windowFor = 'none';
    for (const args of [[], ['/picked/x'], ['token', 'extra'], [{ evil: true }]]) expect(await mock.handlers.get(channel)!(trusted, ...args)).toEqual(REJECTED);
    expect(await mock.handlers.get(channel)!({ sender: { isDestroyed: () => true }, senderFrame: undefined }, '/picked/x')).toEqual(REJECTED);
    expect(await mock.handlers.get(channel)!({ sender: { id: 5, isDestroyed: () => false, mainFrame: 'main' }, senderFrame: 'child' }, '/picked/x')).toEqual(REJECTED);
    expect(mock.calls).toEqual([]);
  });

  it.each(Object.values(FOLDER_IMPORT_CHANNELS))('%s needs exactly one argument from a trusted sender', async (channel) => {
    for (const args of [[], ['a', 'b']]) expect(await mock.handlers.get(channel)!(trusted, ...args)).toMatchObject({ ok: false, error: { code: 'bad-request' } });
  });

  it('a review of a folder the picker did not grant is refused with the fixed sentence', async () => {
    const result = await mock.handlers.get(FOLDER_IMPORT_CHANNELS.preview)!(trusted, '/elsewhere');
    expect(result).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(mock.calls).not.toContain('readdir');
  });

  it('a review of a granted folder answers counts and a token, reading only', async () => {
    const result = await mock.handlers.get(FOLDER_IMPORT_CHANNELS.preview)!(trusted, '/picked/notes') as { ok: boolean; result: { files: number; token: string; consequence: string } };
    expect(result.ok).toBe(true);
    expect(result.result).toMatchObject({ files: 1, consequence: 'remote-write' });
    expect(typeof result.result.token).toBe('string');
  });

  it('a start without a review answers confirmation-required', async () => {
    expect(await mock.handlers.get(FOLDER_IMPORT_CHANNELS.start)!(trusted, 'nope')).toMatchObject({ ok: false, error: { code: 'confirmation-required' } });
  });

  it('the preload exposes exactly these channels, and the Agent upload method has no renderer channel', () => {
    const invoked = [...read('preload.ts').matchAll(/ipcRenderer\.invoke\('(dude:saveSphereImport:[A-Za-z]+)'/g)].map((m) => m[1]!).sort();
    expect(invoked).toEqual(Object.values(FOLDER_IMPORT_CHANNELS).sort());
    expect(read(join('device-store', 'hub-bridge.ts'))).not.toContain('stageImportFile');
    expect(read('preload.ts')).not.toContain('stageImportFile');
  });
});
