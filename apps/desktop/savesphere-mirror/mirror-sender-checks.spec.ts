import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Every `dude:savesphereMirror:*` channel main registers refuses an untrusted sender and a child frame (32-SS3, Milestone 920, as the Milestone 911 suite does for the watched-folder channels), whatever its
 * arguments are, and does nothing. The channel list is read from the source (`MIRROR_CHANNELS`), so a channel added later without the check, or one the preload exposes but main never registered, fails here.
 */
const mock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  trusted: true,
  sent: [] as string[],
  calls: [] as string[],
}));

vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\userdata', on: vi.fn() },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => { mock.handlers.set(channel, fn); } },
  BrowserWindow: { fromWebContents: () => (mock.trusted ? {} : null) },
  powerMonitor: { on: vi.fn() },
  shell: { showItemInFolder: (p: string) => { mock.calls.push(`show ${p}`); }, trashItem: vi.fn() },
}));
vi.mock('../fs-grants', () => ({ isRootGranted: () => true, normalizeRoot: (p: string) => p, resolveInRoot: (root: string, rel: string) => `${root}/${rel}` }));
vi.mock('../fs-mutation', () => ({ trashToRecycleBin: async () => { mock.calls.push('trash'); } }));
vi.mock('./agent-mirror-port', async () => {
  const kit = await import('./mirror-test-kit');
  const journal = kit.createMemJournal();
  const library = kit.createMemLibrary();
  return {
    createAgentMirrorJournal: () => journal.port, createAgentMirrorLibrary: () => library.port, createAgentMirrorAttachments: () => kit.createMemAttachments().source,
    createMirrorGrantStore: () => ({ load: async () => [], save: async () => { mock.calls.push('save'); } }),
  };
});
vi.mock('./mirror-fs', async () => { const kit = await import('./mirror-test-kit'); return { createNodeMirrorFs: () => kit.createMemMirrorFs().fs }; });

import { MIRROR_CHANNELS, registerMirrorHandlers } from './mirror-bridge';

const here = (name: string): string => join(import.meta.dirname, name);
const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const INVOKE = Object.values(MIRROR_CHANNELS).filter((c) => !/statusChanged|incomingReady/.test(c));
const trustedEvent = { sender: { id: 5, isDestroyed: () => false, mainFrame: 'main' }, senderFrame: undefined };
const FORBIDDEN = { ok: false, error: { code: 'forbidden', message: 'Not allowed.' } };

beforeAll(() => {
  const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (c: string) => { mock.sent.push(c); } } };
  registerMirrorHandlers(win as never);
});

describe('mirror IPC sender checks', () => {
  it('registers exactly the invoke channels the source lists, and the preload exposes each', () => {
    expect([...mock.handlers.keys()].sort()).toEqual([...INVOKE].sort());
    const preload = readFileSync(join(import.meta.dirname, '..', 'preload.ts'), 'utf8');
    for (const channel of INVOKE) expect(preload, channel).toContain(`'${channel}'`);
    expect(preload).toContain(MIRROR_CHANNELS.incomingReady);
    expect(INVOKE.length).toBeGreaterThanOrEqual(10);
  });

  it('no channel is registered without the sender check', () => {
    const source = strip(readFileSync(here('mirror-bridge.ts'), 'utf8'));
    const lines = source.split('\n').filter((l) => l.includes('ipcMain.handle('));
    expect(lines.length).toBe(INVOKE.length);
    for (const line of lines) expect(line).toContain('isTrustedSender(event)');
  });

  it('every channel refuses an untrusted window and a child frame, whatever the arguments, and does nothing', async () => {
    const args: unknown[][] = [[], [{}], [null], ['x'], [{ grantId: 'grant-1', itemId: 'item-00000001' }], [{ eventId: '00000000-0000-0000-0000-000000000000', outcome: 'retry' }]];
    for (const channel of INVOKE) {
      const handler = mock.handlers.get(channel)!;
      for (const a of args) {
        mock.trusted = false;
        expect(await handler(trustedEvent, ...a), `${channel} untrusted window`).toEqual(FORBIDDEN);
        mock.trusted = true;
        expect(await handler({ sender: trustedEvent.sender, senderFrame: 'child' }, ...a), `${channel} child frame`).toEqual(FORBIDDEN);
      }
    }
    mock.trusted = true;
    expect(mock.calls).toEqual([]);
  });

  it('a trusted caller with bad arguments gets the fixed bad-request sentence', async () => {
    const bad = { ok: false, error: { code: 'bad-request', message: 'That request was not valid.' } };
    mock.trusted = true;
    expect(await mock.handlers.get(MIRROR_CHANNELS.resolveIncoming)!(trustedEvent, { eventId: '../x', outcome: 'applied' })).toEqual(bad);
    expect(await mock.handlers.get(MIRROR_CHANNELS.takeIncoming)!(trustedEvent, { limit: 9999 })).toEqual(bad);
    expect(await mock.handlers.get(MIRROR_CHANNELS.showConflict)!(trustedEvent, { grantId: '../x', itemId: 'item-00000001' })).toEqual(bad);
    expect(await mock.handlers.get(MIRROR_CHANNELS.listAttention)!(trustedEvent, { grantId: 'grant-1', limit: 0 })).toEqual(bad);
    expect(mock.calls).toEqual([]);
  });
});
