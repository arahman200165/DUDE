import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const mock = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => unknown>() }));
vi.mock('electron', () => ({
  app: { getPath: () => 'C:/ud', isPackaged: false },
  ipcMain: { handle: (channel: string, handler: (...args: any[]) => unknown) => mock.handlers.set(channel, handler) },
}));

import type { AgentEvent } from '@dude-devtools/contracts';
import { CAPTURE_AGENT_METHODS, CAPTURE_CHANGED_CHANNEL, CAPTURE_METHODS } from '@dude-devtools/contracts';
import { DeviceStoreError } from './agent-host';
import type { DeviceStoreHost } from './agent-host';
import { registerCaptureHandlers } from './capture-bridge';

const own = { id: 'own', send: vi.fn(), isDestroyed: () => false };
const foreign = { id: 'foreign' };
const window = { webContents: own, isDestroyed: () => false } as any;
type Handler = (event: { sender: unknown }, ...args: unknown[]) => Promise<any>;
const call = (channel: string, sender: unknown, ...args: unknown[]) => (mock.handlers.get(channel) as Handler)({ sender }, ...args);

const VALID: Record<string, { args: unknown[]; params: unknown; invalid: unknown[][] }> = {
  'capture.submit': { args: [{ channel: 'drop', text: 'x', paths: ['C:\\Users\\a\\f.txt'] }], params: { channel: 'drop', text: 'x', paths: ['C:\\Users\\a\\f.txt'] }, invalid: [[], [{}, {}], [{ channel: 'evil' }], [{ channel: 'drop', paths: ['relative'] }], [{ channel: 'drop', paths: ['C:\\a\\..\\b'] }], [{ channel: 'drop', url: 'file:///C:/x' }], [{ channel: 'drop', token: 'x' }]] },
  'capture.list': { args: [{ limit: 5 }], params: { limit: 5 }, invalid: [[], [{ limit: 0 }], [{ states: ['nope'] }], [{ x: 1 }]] },
  'capture.retry': { args: [{ key: 'capture-key-0001' }], params: { key: 'capture-key-0001' }, invalid: [[], [{}], [{ key: '../x' }], [{ key: 5 }]] },
  'capture.discard': { args: [{ key: 'capture-key-0001', confirmed: true }], params: { key: 'capture-key-0001', confirmed: true }, invalid: [[], [{ key: 'capture-key-0001' }], [{ key: 'capture-key-0001', confirmed: 'yes' }]] },
  'capture.status': { args: [], params: {}, invalid: [[{}], [1]] },
};

describe('capture bridge', () => {
  let calls: Array<{ method: string; params: unknown }>;
  let listeners: Set<(e: AgentEvent) => void>;
  let handler: (method: string) => unknown;
  beforeEach(() => {
    mock.handlers.clear();
    own.send.mockClear();
    calls = [];
    listeners = new Set();
    handler = () => ({ ok: true });
    const host = {
      call: async (method: string, params: unknown) => { calls.push({ method, params }); const out = handler(method); if (out instanceof Error) throw out; return out; },
      onEvent: (l: (e: AgentEvent) => void) => { listeners.add(l); return () => listeners.delete(l); },
    } as unknown as DeviceStoreHost;
    registerCaptureHandlers(window, () => host);
  });

  it('registers one channel per method from the contract table, and the preload names exactly those', () => {
    expect([...mock.handlers.keys()].sort()).toEqual(CAPTURE_AGENT_METHODS.map((m) => CAPTURE_METHODS[m].channel).sort());
    expect([...CAPTURE_AGENT_METHODS].sort()).toEqual(Object.keys(VALID).sort());
    const preload = readFileSync(resolve(__dirname, '../preload.ts'), 'utf-8');
    for (const m of CAPTURE_AGENT_METHODS) expect(preload).toContain(`'${CAPTURE_METHODS[m].channel}'`);
    const used = [...preload.matchAll(/'(dude:savesphere:capture:[A-Za-z]+)'/g)].map((m) => m[1]);
    const allowed = new Set([...CAPTURE_AGENT_METHODS.map((m) => CAPTURE_METHODS[m].channel), CAPTURE_CHANGED_CHANNEL]);
    for (const channel of used) expect(allowed.has(channel), channel).toBe(true);
  });

  it.each(CAPTURE_AGENT_METHODS)('%s: foreign sender, bad arity and hostile payloads never reach the agent', async (method) => {
    const v = VALID[method];
    const channel = CAPTURE_METHODS[method].channel;
    expect(await call(channel, foreign, ...v.args)).toEqual({ ok: false, error: { code: 'forbidden', message: 'forbidden' } });
    for (const args of v.invalid) expect(await call(channel, own, ...args), JSON.stringify(args)).toMatchObject({ ok: false, error: { code: 'bad-request' } });
    expect(calls).toEqual([]);
  });

  it.each(CAPTURE_AGENT_METHODS)('%s forwards the parsed params and wraps the result', async (method) => {
    handler = () => ({ fine: true });
    const out = await call(CAPTURE_METHODS[method].channel, own, ...VALID[method].args);
    expect(out).toEqual({ ok: true, result: { fine: true } });
    expect(calls).toEqual([{ method, params: VALID[method].params }]);
  });

  it('turns an agent error into a code and message, never a stack', async () => {
    handler = () => new DeviceStoreError('file-unreadable', 'A file could not be read.');
    expect(await call(CAPTURE_METHODS['capture.status'].channel, own)).toEqual({ ok: false, error: { code: 'file-unreadable', message: 'A file could not be read.' } });
    handler = () => new Error('C:\\secret\\stack');
    expect(JSON.stringify(await call(CAPTURE_METHODS['capture.status'].channel, own))).not.toContain('secret');
  });

  it('pushes capture.changed to the window only', () => {
    const status = { blockedBy: null, message: null, counts: { locallySaved: 1, pendingUpload: 0, savedToHub: 0, failed: 0 }, nextAttemptAt: null, draining: false };
    listeners.forEach((l) => l({ event: 'capture.changed', status } as unknown as AgentEvent));
    listeners.forEach((l) => l({ event: 'sync.changed' } as unknown as AgentEvent));
    expect(own.send).toHaveBeenCalledTimes(1);
    expect(own.send).toHaveBeenCalledWith(CAPTURE_CHANGED_CHANNEL, status);
  });
});
