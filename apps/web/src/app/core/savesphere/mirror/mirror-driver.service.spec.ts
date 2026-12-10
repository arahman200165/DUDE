import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopMirrorPushPayload } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { PLATFORM_BRIDGE } from '../../platform/platform-bridge.adapter';
import { fakeElectronBridge } from '../../platform/testing/fake-electron-bridge';
import { fakeSaveSphereBridge } from '../../platform/testing/fake-savesphere-bridge';
import { MIRROR_PAYLOAD_SOURCE, SaveSphereMirrorDriverService } from './mirror-driver.service';
import { fakeMirrorBridge, mirrorGrant } from './savesphere-mirror.spec-helper';

const payload = (itemId: string): DesktopMirrorPushPayload => ({
  itemId, type: 'note', title: itemId, trashed: false, body: 'x', tags: [], notebooks: [], collectionIds: [], created: '2026-12-09T10:00:00Z', updated: '2026-12-09T10:00:00Z', attachments: [],
});

function setup(options: { grants?: ReturnType<typeof mirrorGrant>[]; withMirror?: boolean } = {}) {
  TestBed.resetTestingModule();
  const mirror = fakeMirrorBridge({ grants: options.grants ?? [] });
  const replica = fakeSaveSphereBridge();
  const onChanged = vi.spyOn(replica, 'onChanged');
  const build = vi.fn(async (id: string) => payload(id));
  const bridge = fakeElectronBridge({ savesphere: replica, ...(options.withMirror === false ? {} : { savesphereMirror: mirror }) });
  TestBed.configureTestingModule({ providers: [{ provide: PLATFORM_BRIDGE, useValue: { get: () => bridge } }, { provide: MIRROR_PAYLOAD_SOURCE, useValue: () => ({ build }) }] });
  const service = TestBed.inject(SaveSphereMirrorDriverService);
  return { service, mirror, replica, onChanged, build };
}

describe('SaveSphereMirrorDriverService', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('does nothing where the mirror bridge is absent', async () => {
    const { service, onChanged } = setup({ withMirror: false });
    await service.start();
    expect(service.activeDriver).toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('with no grant it starts no driver and does not listen to the change feed', async () => {
    const { service, mirror, onChanged } = setup();
    await service.start();
    expect(mirror.status).toHaveBeenCalledTimes(1);
    expect(mirror.listenerCount).toBe(1);
    expect(service.activeDriver).toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
    service.stop();
    expect(mirror.listenerCount).toBe(0);
  });

  it('with a grant it feeds the changed item and document ids to the driver, debounced, and pushes through the mirror bridge', async () => {
    const { service, mirror, replica, build } = setup({ grants: [mirrorGrant()] });
    await service.start();
    expect(service.activeDriver?.isRunning).toBe(true);
    replica.emitChanged({ items: ['a', 'b'], docs: ['b', 'c'] });
    await vi.advanceTimersByTimeAsync(1499);
    expect(mirror.pushItem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mirror.pushItem.mock.calls.map((call) => call[0].itemId).sort()).toEqual(['a', 'b', 'c']);
    expect(build).toHaveBeenCalledTimes(3);
  });

  it('with a grant it also runs the incoming runner: it pumps at start, on main\'s ping and on a slow timer, and stops with the last grant', async () => {
    const { service, mirror } = setup({ grants: [mirrorGrant()] });
    await service.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(service.activeRunner).not.toBeNull();
    expect(mirror.takeIncoming).toHaveBeenCalledTimes(1);
    mirror.emitIncomingReady();
    await vi.advanceTimersByTimeAsync(10);
    expect(mirror.takeIncoming).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mirror.takeIncoming).toHaveBeenCalledTimes(3);
    mirror.state.grants = [];
    mirror.emitStatus();
    expect(service.activeRunner).toBeNull();
    mirror.emitIncomingReady();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mirror.takeIncoming).toHaveBeenCalledTimes(3);
  });

  it('with no grant there is no incoming runner and no subscription to main\'s ping', async () => {
    const { service, mirror } = setup();
    await service.start();
    expect(service.activeRunner).toBeNull();
    expect(mirror.onIncomingReady).not.toHaveBeenCalled();
  });

  it('a truncated change feed rescans every grant with restart', async () => {
    const { service, mirror, replica } = setup({ grants: [mirrorGrant(), mirrorGrant({ grantId: 'g2', folderName: 'other' })] });
    await service.start();
    replica.emitChanged({ items: [], docs: [], itemsTruncated: true });
    await vi.advanceTimersByTimeAsync(10);
    const restarts = mirror.callsOf('initialSync').map((call) => call.params as { grantId: string; restart?: boolean }).filter((params) => params.restart === true);
    expect(restarts.map((params) => params.grantId)).toEqual(['g1', 'g2']);
  });

  it('runs the initial sync of a grant that has not finished it, pushing every id the main process returns', async () => {
    const { service, mirror } = setup({ grants: [mirrorGrant({ phase: 'catching-up', initialSync: { done: false, processed: 0, total: 2 } })] });
    mirror.initialSync
      .mockImplementationOnce(async () => ({ ok: true as const, result: { itemIds: ['x', 'y'], processed: 2, total: 2, done: false } }))
      .mockImplementationOnce(async () => ({ ok: true as const, result: { itemIds: [], processed: 2, total: 2, done: true } }));
    await service.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(mirror.pushItem.mock.calls.map((call) => call[0].itemId).sort()).toEqual(['x', 'y']);
    expect(mirror.initialSync.mock.calls[1]?.[0]).toMatchObject({ grantId: 'g1', completedThrough: 'y' });
  });

  it('a finished grant does not run an initial sync', async () => {
    const { service, mirror } = setup({ grants: [mirrorGrant()] });
    await service.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(mirror.initialSync).not.toHaveBeenCalled();
  });

  it('starts the driver when the first grant appears and stops it, with its subscription, when the last one goes', async () => {
    const { service, mirror, replica, onChanged } = setup();
    await service.start();
    mirror.state.grants = [mirrorGrant()];
    mirror.emitStatus();
    expect(service.activeDriver?.isRunning).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(1);
    replica.emitChanged({ items: ['a'], docs: [] });
    await vi.advanceTimersByTimeAsync(1500);
    expect(mirror.pushItem).toHaveBeenCalledTimes(1);
    replica.emitChanged({ items: ['b'], docs: [] });
    mirror.state.grants = [];
    mirror.emitStatus();
    expect(service.activeDriver).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mirror.pushItem).toHaveBeenCalledTimes(1);
  });

  it('start is idempotent and stop is final for that start', async () => {
    const { service, mirror } = setup({ grants: [mirrorGrant()] });
    await service.start();
    await service.start();
    expect(mirror.onStatusChanged).toHaveBeenCalledTimes(1);
    service.stop();
    expect(service.activeDriver).toBeNull();
    expect(mirror.listenerCount).toBe(0);
  });
});
