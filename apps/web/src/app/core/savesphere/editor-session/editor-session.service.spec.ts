import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopMirrorIncomingResult } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { PLATFORM_BRIDGE } from '../../platform/platform-bridge.adapter';
import { fakeElectronBridge } from '../../platform/testing/fake-electron-bridge';
import { EDITOR_PAYLOAD_SOURCE, EDITOR_SAVE_HANDLER, ExternalEditorService } from './editor-session.service';
import { editorPayload, editorSession, fakeEditorBridge } from './editor-session.spec-helper';

function setup(bridge: ReturnType<typeof fakeEditorBridge> | undefined, build = vi.fn(async (id: string) => editorPayload(id)), handle = vi.fn(async (e: { eventId: string }): Promise<DesktopMirrorIncomingResult> => ({ eventId: e.eventId, outcome: 'ignored' }))) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      { provide: PLATFORM_BRIDGE, useValue: { get: () => (bridge === undefined ? fakeElectronBridge() : fakeElectronBridge({ savesphereEditor: bridge })) } },
      { provide: EDITOR_PAYLOAD_SOURCE, useValue: () => ({ build }) },
      { provide: EDITOR_SAVE_HANDLER, useValue: () => ({ handle }) },
    ],
  });
  return { service: TestBed.inject(ExternalEditorService), build, handle };
}
afterEach(() => { TestBed.inject(ExternalEditorService).shutdown(); vi.useRealTimers(); });

describe('ExternalEditorService', () => {
  it('is unavailable and does nothing without the desktop bridge', async () => {
    const { service } = setup(undefined);
    expect(service.available()).toBe(false);
    await service.start();
    expect(await service.open('item-00000001')).toEqual({ ok: false, code: 'unavailable' });
    await service.stop('item-00000001');
  });

  it('reads the sessions once, follows status pushes and brings waiting saves through the handler', async () => {
    const bridge = fakeEditorBridge([editorSession()]);
    bridge.state.saves.push({ eventId: '00000000-0000-4000-8000-000000000001', itemId: 'item-00000001', fileText: 't', fileHash: 'h', baseBody: 'b', frontMatterRaw: null });
    const { service, handle } = setup(bridge);
    await service.start();
    expect(service.sessionFor('item-00000001')).toMatchObject({ state: 'editing' });
    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
    expect(bridge.state.answers).toHaveLength(1);
    bridge.emitStatus([editorSession({ state: 'needs-attention', reason: 'conflict' })]);
    expect(service.sessionFor('item-00000001')).toMatchObject({ reason: 'conflict' });
    bridge.state.saves.push({ eventId: '00000000-0000-4000-8000-000000000002', itemId: 'item-00000001', fileText: 't2', fileHash: 'h2', baseBody: 'b', frontMatterRaw: null });
    bridge.emitSavesReady();
    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(2));
    await service.start(); // idempotent
    expect(bridge.listenerCount).toBe(2);
    service.shutdown();
    expect(bridge.listenerCount).toBe(0);
  });

  it('open builds the payload from the item id, sends only that, and records the session', async () => {
    const bridge = fakeEditorBridge();
    const { service, build } = setup(bridge);
    expect(await service.open('item-00000001')).toEqual({ ok: true, reopened: false });
    expect(build).toHaveBeenCalledWith('item-00000001');
    expect(bridge.open).toHaveBeenCalledWith(expect.objectContaining({ itemId: 'item-00000001', body: 'Body.\n' }));
    expect(Object.keys(bridge.open.mock.calls[0]![0] as object)).not.toEqual(expect.arrayContaining(['path', 'fileName']));
    expect(service.sessionFor('item-00000001')).toBeDefined();
    expect(await service.open('item-00000001')).toEqual({ ok: true, reopened: true });
    expect(service.sessions()).toHaveLength(1);
  });

  it('open reports closed codes: a closed failure from main, a trashed note, a note the replica has no payload for', async () => {
    const bridge = fakeEditorBridge();
    bridge.state.openError = 'open-failed';
    const { service, build } = setup(bridge);
    expect(await service.open('item-00000001')).toEqual({ ok: false, code: 'open-failed' });
    expect(service.sessions()).toEqual([]);
    build.mockResolvedValueOnce(editorPayload('item-00000001', { trashed: true }));
    expect(await service.open('item-00000001')).toEqual({ ok: false, code: 'trashed' });
    build.mockResolvedValueOnce(null as never);
    expect(await service.open('item-00000001')).toEqual({ ok: false, code: 'unavailable' });
    build.mockRejectedValueOnce(new Error('replica down'));
    expect(await service.open('item-00000001')).toEqual({ ok: false, code: 'unavailable' });
  });

  it('stop ends the session; an unsynced stop shows stopping, then refused when the save needs attention, and discard ends it', async () => {
    const bridge = fakeEditorBridge([editorSession()]);
    const { service } = setup(bridge);
    await service.start();
    bridge.state.stopAnswer = { stopped: false, unsynced: true };
    await service.stop('item-00000001');
    expect(service.stopStateFor('item-00000001')).toBe('stopping');
    expect(service.sessionFor('item-00000001')).toBeDefined();
    bridge.emitStatus([editorSession({ state: 'needs-attention', reason: 'conflict' })]);
    expect(service.stopStateFor('item-00000001')).toBe('refused');
    await service.stop('item-00000001', true);
    expect(bridge.stop).toHaveBeenLastCalledWith({ itemId: 'item-00000001', discard: true });
    expect(service.sessionFor('item-00000001')).toBeUndefined();
    expect(service.stopStateFor('item-00000001')).toBeUndefined();
  });

  it('a stop that went through clears when the session disappears from the status', async () => {
    const bridge = fakeEditorBridge([editorSession()]);
    const { service } = setup(bridge);
    await service.start();
    bridge.state.stopAnswer = { stopped: false, unsynced: true };
    await service.stop('item-00000001');
    bridge.emitStatus([]);
    expect(service.stopStateFor('item-00000001')).toBeUndefined();
    expect(service.sessions()).toEqual([]);
  });

  it('closed() stops only a note that has a session', async () => {
    const bridge = fakeEditorBridge([editorSession()]);
    const { service } = setup(bridge);
    await service.start();
    await service.closed('item-00000002');
    expect(bridge.stop).not.toHaveBeenCalled();
    await service.closed('item-00000001');
    expect(bridge.stop).toHaveBeenCalledWith({ itemId: 'item-00000001' });
  });
});
