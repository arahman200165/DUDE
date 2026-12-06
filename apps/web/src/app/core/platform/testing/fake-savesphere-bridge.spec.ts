import { describe, expect, it, vi } from 'vitest';
import { fakeElectronBridge } from './fake-electron-bridge';
import { fakeSaveSphereBridge } from './fake-savesphere-bridge';

describe('fakeSaveSphereBridge', () => {
  it('is a drop-in for the desktop bridge member and follows the save-state contract', async () => {
    const bridge = fakeSaveSphereBridge();
    expect(fakeElectronBridge({ savesphere: bridge }).savesphere).toBe(bridge);
    const created = await bridge.createItem({ title: 'Draft' });
    expect(created).toMatchObject({ ok: true, result: { title: 'Draft', syncState: 'pending' } });
    const id = created.ok ? created.result.id : '';
    await bridge.appendDocUpdate({ itemId: id, update: 'AQID', opId: 'u1' });
    expect(await bridge.appendDocUpdate({ itemId: id, update: 'AQID', opId: 'u1' })).toMatchObject({ ok: true, result: { duplicate: true, save: { state: 'locally-saved' } } });
    expect(await bridge.readDoc({ itemId: id })).toMatchObject({ ok: true, result: { pending: [{ opId: 'u1', update: 'AQID' }] } });
    expect(await bridge.wipe({})).toMatchObject({ ok: false, error: { code: 'pending-changes' } });
    bridge.settle();
    expect(await bridge.getSaveStates({ itemIds: [id] })).toMatchObject({ ok: true, result: [{ state: 'saved-to-hub', outstanding: 0 }] });
    await bridge.trashItem({ itemId: id });
    expect(await bridge.listItems()).toMatchObject({ ok: true, result: [] });
    expect(await bridge.listItems({ filter: { trashed: true } })).toMatchObject({ ok: true, result: [{ id }] });
    expect(bridge.calls.map((c) => c.method)).toContain('trashItem');
  });

  it('pushes the events a screen subscribes to, and unsubscribes', () => {
    const bridge = fakeSaveSphereBridge();
    const onChanged = vi.fn();
    const off = bridge.onChanged(onChanged);
    bridge.emitChanged({ items: ['a'] });
    off();
    bridge.emitChanged({ items: ['b'] });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(onChanged.mock.calls[0][0]).toMatchObject({ source: 'sync', items: ['a'] });
  });

  it('serves a seeded attachment in slices', async () => {
    const bridge = fakeSaveSphereBridge();
    bridge.seedAttachment({ id: 'a1', itemId: 'n1', sha256: 'x', name: 'f.bin', mediaType: 'application/octet-stream', size: 4, role: 'attachment', trashedAt: null, createdAt: '2026-12-06T10:00:00.000Z' }, Uint8Array.from([1, 2, 3, 4]));
    expect(await bridge.readAttachment({ attachmentId: 'a1', start: 1, length: 2 })).toMatchObject({ ok: true, result: { base64: 'AgM=', start: 1, end: 2, size: 4 } });
    expect(await bridge.readAttachment({ attachmentId: 'missing' })).toMatchObject({ ok: false, error: { code: 'not-found' } });
  });
});
