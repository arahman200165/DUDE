import 'fake-indexeddb/auto';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHubBridge } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { DeviceIdentityService } from '../device/device-identity.service';
import { DeviceResetService } from '../device/device-reset.service';
import { createDesktopHubAdmin } from '../hub/desktop-hub-admin.adapter';
import { PersistenceService } from '../persistence/persistence.service';
import { PLATFORM_BRIDGE } from '../platform/platform-bridge.adapter';
import { fakeSaveSphereBridge } from '../platform/testing/fake-savesphere-bridge';
import { ClearAllDataService } from '../workspace/clear-all-data';
import { wipeSaveSphereReplica } from './savesphere-replica-wipe';

const withBridge = (bridge: unknown): void => {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [{ provide: PLATFORM_BRIDGE, useValue: { get: () => bridge } }] });
};

describe('wiping the desktop SaveSphere copy', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('reports what happened and never throws', async () => {
    const bridge = fakeSaveSphereBridge();
    expect(await wipeSaveSphereReplica(() => undefined)).toBe('none');
    expect(await wipeSaveSphereReplica(() => bridge)).toBe('wiped');
    bridge.seedItem({ id: 'a' });
    await bridge.editItem({ itemId: 'a', patch: { title: 'unsent' } });
    // unsent edits are kept unless the caller says they may go
    expect(await wipeSaveSphereReplica(() => bridge)).toBe('kept');
    expect(await wipeSaveSphereReplica(() => bridge, { discardPending: true })).toBe('wiped');
    bridge.wipe = () => Promise.resolve({ ok: false, error: { code: 'wipe-failed', message: 'x' } });
    expect(await wipeSaveSphereReplica(() => bridge)).toBe('failed');
    bridge.wipe = () => Promise.reject(new Error('ipc'));
    expect(await wipeSaveSphereReplica(() => bridge)).toBe('failed');
  });

  it('wipes after a successful desktop Clear data, and only then', async () => {
    const bridge = fakeSaveSphereBridge();
    const apply = vi.fn(async (request: { kind: string }) => (request.kind === 'broken' ? { ok: false as const, error: 'failed' } : { ok: true as const }));
    withBridge({ savesphere: bridge, store: { reset: { apply } } });
    TestBed.overrideProvider(PersistenceService, { useValue: {} });
    TestBed.overrideProvider(ClearAllDataService, { useValue: {} });
    TestBed.overrideProvider(DeviceIdentityService, { useValue: {} });
    const reset = TestBed.inject(DeviceResetService);
    const wipe = vi.spyOn(bridge, 'wipe');
    await reset.apply({ kind: 'clear-data', token: 't' });
    expect(wipe).toHaveBeenCalledTimes(1);
    apply.mockResolvedValueOnce({ ok: false as never, error: 'invalid-token' } as never);
    await reset.apply({ kind: 'clear-data', token: 't' });
    expect(wipe).toHaveBeenCalledTimes(1);
    // a device reset is wiped by the Agent itself
    await reset.apply({ kind: 'reset-device', token: 't' });
    expect(wipe).toHaveBeenCalledTimes(1);
  });

  describe('leaving or changing the Hub', () => {
    const hubBridge = (instance: string, next: string) => {
      const enrollment = { deviceId: 'd', environmentId: 'e', hubInstanceId: next, hubUrl: 'https://hub.example' };
      return {
        status: vi.fn(async () => ({ ok: true as const, result: { enrollmentState: 'enrolled', hubInstanceId: instance } })),
        reconnect: vi.fn(async () => ({ ok: true as const, result: enrollment })),
        unenroll: vi.fn(async () => ({ ok: true as const, result: { unenrolled: true, hubNotified: true } })),
      } as unknown as DesktopHubBridge;
    };

    it('wipes (discarding unsent edits for a library that is gone) when the device leaves the Hub', async () => {
      const wipeReplica = vi.fn(async () => 'wiped');
      const admin = createDesktopHubAdmin(() => hubBridge('h1', 'h1'), { wipeReplica });
      await admin.unenroll(false);
      expect(wipeReplica).toHaveBeenCalledWith(true);
    });

    it('wipes only when a reconnect lands on a different Hub, never for the same one', async () => {
      const same = vi.fn(async () => 'wiped');
      await createDesktopHubAdmin(() => hubBridge('h1', 'h1'), { wipeReplica: same }).reconnect({ pairingString: 'dude-pair:v1:x', acknowledged: true });
      expect(same).not.toHaveBeenCalled();
      const different = vi.fn(async () => 'wiped');
      await createDesktopHubAdmin(() => hubBridge('h1', 'h2'), { wipeReplica: different }).reconnect({ pairingString: 'dude-pair:v1:x', acknowledged: true });
      expect(different).toHaveBeenCalledWith(true);
    });

    it('does not let a failing wipe fail the unenroll', async () => {
      const admin = createDesktopHubAdmin(() => hubBridge('h1', 'h1'), { wipeReplica: () => Promise.reject(new Error('boom')) });
      await expect(admin.unenroll(false)).resolves.toMatchObject({ unenrolled: true });
    });
  });
});
