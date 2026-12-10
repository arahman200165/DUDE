import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';

const mock = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => unknown>() }));
vi.mock('electron', () => ({
  app: { getPath: () => 'C:/ud', isPackaged: false },
  ipcMain: { handle: (channel: string, handler: (...args: any[]) => unknown) => mock.handlers.set(channel, handler) },
}));

import type { AgentEvent, AgentMethod, AgentMethodMap } from '@dude-devtools/contracts';
import { SAVESPHERE_METHODS } from '@dude-devtools/contracts';
import type { HubRuntime } from '../../device-agent/src/hub/index.js';
import { createRpcServer } from '../../device-agent/src/rpc/server.js';
import type { RpcServer } from '../../device-agent/src/rpc/server.js';
import type { SyncRuntime } from '../../device-agent/src/sync/sync-runtime.js';
import { REPLICA_DB_FILE } from '../../device-agent/src/savesphere/replica-db.js';
import { REPLICA_BLOBS_DIR } from '../../device-agent/src/savesphere/replica-runtime.js';
import { bytesOf, hubAttachment, hubItem } from '../../device-agent/src/savesphere/replica-fixtures.js';
import { cleanupReplicaDirs, makeRuntimeRig } from '../../device-agent/src/savesphere/replica-runtime-fixtures.js';
import type { RuntimeRig } from '../../device-agent/src/savesphere/replica-runtime-fixtures.js';
import { cleanupTemp, openReady, tempDir } from '../../device-agent/src/testing/test-utils.js';
import { DeviceStoreError } from './agent-host';
import type { DeviceStoreHost } from './agent-host';
import { registerSaveSphereHandlers } from './savesphere-bridge';

/**
 * Milestone 878: the IPC handlers over the REAL Agent RPC server and the REAL replica (a temp directory, `node:sqlite`, the file blob store), with a fake Hub
 * port. Everything between the renderer's call and the database runs for real: sender check, strict parse in main, the Agent's own parse, the runtime, the
 * replica services and the sync driver. Only the Hub (an in-memory fake), the device sync runtime and the clock-driven timers are stand-ins.
 */

const own = { id: 'own', send: vi.fn(), isDestroyed: () => false };
const window = { webContents: own, isDestroyed: () => false } as any;
const NOW = new Date('2026-12-06T12:00:00.000Z');

type Handler = (event: { sender: unknown }, ...args: unknown[]) => Promise<any>;
const ipc = async (method: keyof typeof SAVESPHERE_METHODS, ...args: unknown[]): Promise<any> => (mock.handlers.get(SAVESPHERE_METHODS[method].channel) as Handler)({ sender: own }, ...args);
const b64 = (...values: number[]): string => Buffer.from(Uint8Array.from(values)).toString('base64');

interface Wired { rig: RuntimeRig; rpc: RpcServer; rawCall: (method: string, params?: unknown) => Promise<any>; unenrolled: number[]; sync: SyncRuntime }

function wire(): Wired {
  mock.handlers.clear();
  own.send.mockClear();
  const rig = makeRuntimeRig();
  const unenrolled: number[] = [];
  const hub = { manager: { unenroll: async () => { unenrolled.push(1); return { hubStillListsDevice: false }; }, resetToStandalone: () => undefined, owner: { signOut: async () => undefined } } } as unknown as HubRuntime;
  const sync = {
    convertToStandalone: () => ({ droppedOps: 0 }), standaloneApply: () => rig.sync.status(), afterReset: () => undefined, stop: () => undefined,
  } as unknown as SyncRuntime;
  const rpc = createRpcServer(openReady(tempDir()), { now: () => NOW, randomBytes: (n) => new Uint8Array(randomBytes(n)), replica: rig.runtime, hub, sync });
  let id = 0;
  const rawCall = async (method: string, params: unknown = {}): Promise<any> => rpc.handle({ id: ++id, method: method as AgentMethod, params } as never);
  const listeners = new Set<(e: AgentEvent) => void>();
  rig.runtime.onStatus((status) => listeners.forEach((l) => l({ type: 'event', event: 'savesphere.status', status })));
  rig.runtime.onChange((change) => listeners.forEach((l) => l({ type: 'event', event: 'savesphere.changed', change })));
  const host = {
    call: async (method: AgentMethod, params: AgentMethodMap[AgentMethod]['params']) => {
      const response = await rpc.handle({ id: ++id, method, params } as never);
      if (!response.ok) throw new DeviceStoreError(response.error.code, response.error.message);
      return response.result;
    },
    onEvent: (l: (e: AgentEvent) => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
  } as unknown as DeviceStoreHost;
  registerSaveSphereHandlers(window, () => host);
  return { rig, rpc, rawCall, unenrolled, sync };
}

afterEach(async () => {
  await cleanupReplicaDirs();
  cleanupTemp();
});

async function enrolled(w: Wired): Promise<void> {
  w.rig.runtime.start();
  expect(await ipc('savesphere.enable', {})).toMatchObject({ ok: true, result: { status: { phase: 'needs-confirm' } } });
  expect(await ipc('savesphere.confirm', {})).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(w.rig.runtime.status().lastRun?.outcome).toBe('ok'));
}

describe('the IPC handlers over the real Agent and replica', () => {
  it('walks the owner flow: category off, enable, preview, confirm, first sync, read, offline edit, upload', async () => {
    const w = wire();
    w.rig.hub.addItem(hubItem('n1', { title: 'From the Hub', tags: ['inbox'] }));
    w.rig.hub.acceptDocUpdates('n1', [bytesOf(1, 2), bytesOf(3)]);
    w.rig.hub.compactDoc('n1');
    w.rig.hub.snapshotOf = () => bytesOf(1, 2, 3);
    const bytes = Uint8Array.from({ length: 40 }, (_, i) => i);
    w.rig.hub.addAttachment(hubAttachment('att1', 'n1', bytes), bytes);
    w.rig.runtime.start();

    // The category is on in the fake; flip it off first: nothing exists and every read says why.
    w.rig.sync.setCategories({ savesphere: false });
    expect(await ipc('savesphere.status')).toMatchObject({ ok: true, result: { phase: 'category-off', localCopy: { exists: false } } });
    expect(await ipc('savesphere.items.list', {})).toMatchObject({ ok: false, error: { code: 'category-off' } });
    expect(existsSync(path.join(w.rig.dir, REPLICA_DB_FILE))).toBe(false);
    w.rig.sync.setCategories({ savesphere: true });

    expect(await ipc('savesphere.enable', { budgetBytes: 1024 ** 3 })).toMatchObject({ ok: true, result: { status: { phase: 'needs-confirm' } } });
    expect(w.rig.hub.calls).not.toContain('readFeed');
    expect(await ipc('savesphere.confirm', { budgetBytes: 1024 ** 3 })).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect((await ipc('savesphere.items.get', { itemId: 'n1' })).result).toMatchObject({ title: 'From the Hub', syncState: 'synced' }));
    await vi.waitFor(async () => expect((await ipc('savesphere.attachments.list', { itemId: 'n1' })).result[0]).toMatchObject({ blob: 'present' }));

    const doc = (await ipc('savesphere.doc.read', { itemId: 'n1' })).result;
    expect(doc).toMatchObject({ itemId: 'n1', baseSeq: 2, lastSeq: 2, pending: [] });
    expect(Buffer.from(doc.snapshot, 'base64').length).toBeGreaterThan(0);
    const slice = (await ipc('savesphere.attachments.read', { attachmentId: 'att1', start: 5, length: 5 })).result;
    expect([...Buffer.from(slice.base64, 'base64')]).toEqual([5, 6, 7, 8, 9]);
    expect((await ipc('savesphere.tags.list')).result).toEqual([{ name: 'inbox', id: null, itemCount: 1 }]);

    // Offline: a new note, a document update with derived passages, a metadata edit.
    w.rig.manager.set('offline');
    const created = (await ipc('savesphere.items.create', { title: 'Written offline' })).result;
    const appended = await ipc('savesphere.doc.append', {
      itemId: created.id, update: b64(9, 9), derived: { passages: [{ blockId: 'b1', kind: 'paragraph', text: 'quokka sighting' }], links: [{ blockId: 'b1', targetItemId: 'n1' }] },
    });
    expect(appended).toMatchObject({ ok: true, result: { duplicate: false, save: { state: 'locally-saved', outstanding: 2 } } });
    await ipc('savesphere.items.edit', { itemId: 'n1', patch: { pinned: true } });
    expect((await ipc('savesphere.items.search', { q: 'quokka' })).result.results.map((r: any) => r.item.id)).toEqual([created.id]);
    expect((await ipc('savesphere.backlinks.list', { itemId: 'n1' })).result.map((b: any) => b.fromItemId)).toEqual([created.id]);
    expect((await ipc('savesphere.status')).result).toMatchObject({ phase: 'offline', save: { state: 'locally-saved' } });
    expect((await ipc('savesphere.saveStates', {})).result.map((r: any) => r.itemId).sort()).toEqual([created.id, 'n1'].sort());

    // Online again: everything uploads and the states settle.
    w.rig.manager.set('online');
    await vi.waitFor(async () => expect((await ipc('savesphere.status')).result.save.state).toBe('saved-to-hub'));
    expect(w.rig.hub.items.get(created.id)?.title).toBe('Written offline');
    expect(w.rig.hub.items.get('n1')?.pinned).toBe(true);
    expect([...(w.rig.hub.docs.get(created.id)?.entries[0].bytes ?? [])]).toEqual([9, 9]);

    // The pushes reached the window with ids only.
    const pushed = own.send.mock.calls.map(([channel]) => channel);
    expect(pushed).toContain('dude:savesphere:changed');
    expect(pushed).toContain('dude:savesphere:statusChanged');
    expect(JSON.stringify(own.send.mock.calls)).not.toContain('Written offline');
  });

  it('a hostile payload never reaches the Agent, and one the Agent would refuse comes back with its code', async () => {
    const w = wire();
    await enrolled(w);
    const before = w.rig.hub.calls.length;
    expect(await ipc('savesphere.doc.append', { itemId: 'n1', update: Buffer.alloc(300 * 1024).toString('base64') })).toMatchObject({ ok: false, error: { code: 'bad-request' } });
    expect(await ipc('savesphere.items.list', { filter: { type: 'secure-note' } })).toMatchObject({ ok: false, error: { code: 'bad-request' } });
    expect(await ipc('savesphere.items.edit', { itemId: 'ghost', patch: { title: 'x' } })).toMatchObject({ ok: false, error: { code: 'not-found' } });
    expect(await ipc('savesphere.budget.set', { budgetBytes: 1024 })).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(w.rig.hub.calls.length).toBe(before);
    // The Agent parses again on its own: a caller that skipped main gets the same refusal.
    expect(await w.rawCall('savesphere.items.get', { itemId: '../x' })).toMatchObject({ ok: false, error: { code: 'invalid-params' } });
    expect(await w.rawCall('savesphere.items.list', { filter: { limit: 100_000 } })).toMatchObject({ ok: false, error: { code: 'invalid-params' } });
  });

  it('wipe through IPC refuses with unsent edits, then removes the files', async () => {
    const w = wire();
    await enrolled(w);
    w.rig.manager.set('offline');
    await ipc('savesphere.items.create', { title: 'Unsent' });
    expect(await ipc('savesphere.wipe', {})).toMatchObject({ ok: false, error: { code: 'pending-changes' } });
    expect(await ipc('savesphere.wipe', { discardPending: true })).toMatchObject({ ok: true, result: { phase: 'not-enabled', localCopy: { exists: false } } });
    expect(existsSync(path.join(w.rig.dir, REPLICA_DB_FILE))).toBe(false);
    expect(existsSync(path.join(w.rig.dir, REPLICA_BLOBS_DIR))).toBe(false);
  });

  describe('the paths that lose the right to the library delete the local copy', () => {
    const files = (w: Wired): boolean => existsSync(path.join(w.rig.dir, REPLICA_DB_FILE));

    it('unenrolling wipes it, unsent edits included', async () => {
      const w = wire();
      await enrolled(w);
      w.rig.manager.set('offline');
      await ipc('savesphere.items.create', { title: 'Unsent' });
      expect(files(w)).toBe(true);
      expect(await w.rawCall('hub.unenroll', { force: true })).toMatchObject({ ok: true });
      expect(w.unenrolled).toEqual([1]);
      expect(files(w)).toBe(false);
    });

    it('continuing standalone wipes it', async () => {
      const w = wire();
      await enrolled(w);
      expect(await w.rawCall('sync.standalone.apply', { confirmToken: 't', digest: 'd' })).toMatchObject({ ok: true });
      expect(files(w)).toBe(false);
    });

    it('a device reset wipes it; clearing synced data does not', async () => {
      const w = wire();
      await enrolled(w);
      const clear = await w.rawCall('reset.preview', { kind: 'clear-data' });
      expect(clear.ok).toBe(true);
      expect(await w.rawCall('reset.apply', { kind: 'clear-data', digest: clear.result.digest })).toMatchObject({ ok: true });
      expect(files(w)).toBe(true);
      const device = await w.rawCall('reset.preview', { kind: 'reset-device' });
      expect(device.ok).toBe(true);
      expect(await w.rawCall('reset.apply', { kind: 'reset-device', digest: device.result.digest })).toMatchObject({ ok: true });
      expect(files(w)).toBe(false);
    });

    it('signing the owner out does not delete the replica (it uses the device credential)', async () => {
      const w = wire();
      await enrolled(w);
      expect(await w.rawCall('hub.owner.signOut', {})).toMatchObject({ ok: true });
      expect(files(w)).toBe(true);
      expect((await ipc('savesphere.status')).result.phase).toBe('idle');
    });
  });

  it('answers unavailable on an agent with no replica runtime', async () => {
    mock.handlers.clear();
    const rpc = createRpcServer(openReady(tempDir()), { now: () => NOW, randomBytes: (n) => new Uint8Array(randomBytes(n)) });
    const response = await rpc.handle({ id: 1, method: 'savesphere.status', params: {} } as never);
    expect(response).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });
});
