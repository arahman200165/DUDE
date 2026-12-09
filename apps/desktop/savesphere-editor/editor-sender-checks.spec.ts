import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Every `dude:savesphereEditor:*` channel main registers refuses an untrusted sender and a child frame, whatever its arguments are, and does nothing; the channel list is read from the source
 * (`EDITOR_CHANNELS`), so a channel added without the check, or one the preload exposes but main never registered, fails here (as `mirror-sender-checks.spec.ts` does for the mirror).
 */
const mock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  trusted: true,
  opened: [] as string[],
  sent: [] as string[],
}));

vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\temp', on: vi.fn(), quit: vi.fn() },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => { mock.handlers.set(channel, fn); } },
  BrowserWindow: { fromWebContents: () => (mock.trusted ? {} : null) },
  shell: { openPath: async (p: string) => { mock.opened.push(p); return ''; } },
}));
vi.mock('./editor-fs', async () => {
  const kit = await import('./editor-test-kit');
  return { createNodeEditorFs: () => ({ ...kit.createMemEditorFs().fs, absolute: (sid: string, name: string) => `${sid}/${name}` }) };
});

import { EDITOR_CHANNELS, registerEditorHandlers } from './editor-bridge';

const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const INVOKE = Object.values(EDITOR_CHANNELS).filter((c) => !/statusChanged|savesReady/.test(c));
const trustedEvent = { sender: { id: 5, isDestroyed: () => false, mainFrame: 'main' }, senderFrame: undefined };
const FORBIDDEN = { ok: false, error: { code: 'forbidden', message: 'Not allowed.' } };

beforeAll(() => {
  const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (c: string) => { mock.sent.push(c); } } };
  registerEditorHandlers(win as never);
});

describe('external-editor IPC sender checks', () => {
  it('registers exactly the invoke channels the source lists, and the preload exposes each (and the two pushes)', () => {
    expect([...mock.handlers.keys()].sort()).toEqual([...INVOKE].sort());
    const preload = readFileSync(join(import.meta.dirname, '..', 'preload.ts'), 'utf8');
    for (const channel of INVOKE) expect(preload, channel).toContain(`'${channel}'`);
    expect(preload).toContain(EDITOR_CHANNELS.savesReady);
    expect(preload).toContain(EDITOR_CHANNELS.statusChanged);
    expect(INVOKE).toHaveLength(5);
    // the preload exposes nothing under this namespace that main did not register
    const exposed = [...preload.matchAll(/'(dude:savesphereEditor:[A-Za-z]+)'/g)].map((m) => m[1]);
    expect([...new Set(exposed)].sort()).toEqual(Object.values(EDITOR_CHANNELS).sort());
  });

  it('no channel is registered without the sender check', () => {
    const source = strip(readFileSync(join(import.meta.dirname, 'editor-bridge.ts'), 'utf8'));
    const lines = source.split('\n').filter((l) => l.includes('ipcMain.handle('));
    expect(lines.length).toBe(INVOKE.length);
    for (const line of lines) expect(line).toContain('isTrustedSender(event)');
  });

  it('every channel refuses an untrusted window and a child frame, whatever the arguments, and opens nothing', async () => {
    const args: unknown[][] = [[], [{}], [null], ['x'], [{ itemId: 'item-00000001' }], [{ eventId: '00000000-0000-0000-0000-000000000000', outcome: 'retry' }]];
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
    expect(mock.opened).toEqual([]);
  });

  it('a trusted caller with bad arguments gets the fixed bad-request sentence; a path in the arguments is refused', async () => {
    const bad = { ok: false, error: { code: 'bad-request', message: 'That request was not valid.' } };
    mock.trusted = true;
    expect(await mock.handlers.get(EDITOR_CHANNELS.stop)!(trustedEvent, { itemId: 'item-00000001', path: 'C:\\x' })).toEqual(bad);
    expect(await mock.handlers.get(EDITOR_CHANNELS.open)!(trustedEvent, { itemId: 'C:\\Windows\\x' })).toEqual(bad);
    expect(await mock.handlers.get(EDITOR_CHANNELS.resolveSave)!(trustedEvent, { eventId: '../x', outcome: 'applied' })).toEqual(bad);
    expect(mock.opened).toEqual([]);
  });

  it('a trusted open writes the copy and opens it by session folder and derived name only', async () => {
    const { payloadFor } = await import('./editor-test-kit');
    const result = await mock.handlers.get(EDITOR_CHANNELS.open)!(trustedEvent, payloadFor('item-00000001')) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(mock.opened).toHaveLength(1);
    expect(mock.opened[0]).toMatch(/^[0-9a-f]{16}\/Meeting notes \[00000001\]\.md$/);
  });
});
