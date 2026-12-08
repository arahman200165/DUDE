import 'fake-indexeddb/auto';
import { ApplicationInitStatus } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HUB_ADMIN } from '../hub/hub-admin.token';
import { createUnavailableHubAdmin } from '../hub/unavailable-hub-admin.adapter';
import { PlatformService } from '../platform/platform.service';
import type { CaptureDraft } from './savesphere-capture';
import { CAPTURE_QUEUE_CONTROL, CAPTURE_QUEUE_VIEW } from './savesphere-capture-queue';
import { LazyCaptureQueue, provideSaveSphereCaptureQueue } from './savesphere-capture-queue.lazy';
import { SaveSphereCaptureQueueService } from './savesphere-capture-queue.service';
import { CaptureQueueStore, wipeSaveSphereCaptureDatabase } from './savesphere-capture-queue-store';
import { CAPTURE_SUBMITTER } from './savesphere-capture-submitter';
import { SAVESPHERE } from './savesphere.token';
import { createFakeSaveSpherePort } from './testing/fake-savesphere-port';

const draft = (over: Partial<CaptureDraft> = {}): CaptureDraft => ({ idempotencyKey: '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11', channel: 'quick', clientAt: '2026-12-08T10:00:00.000Z', text: 'hello world', ...over });
const setOnline = (value: boolean): void => { Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => value }); };

function setup(schedule: (callback: () => void, timeout: number) => void = () => undefined) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      { provide: SAVESPHERE, useValue: createFakeSaveSpherePort() },
      { provide: HUB_ADMIN, useValue: { ...createUnavailableHubAdmin(), currentSession: vi.fn(async () => ({ owner: { ownerId: 'owner-1' } })) } },
      { provide: PlatformService, useValue: { hostKind: 'hub-web' } },
      ...provideSaveSphereCaptureQueue(schedule),
    ],
  });
  return TestBed.inject(LazyCaptureQueue);
}

beforeEach(async () => {
  await wipeSaveSphereCaptureDatabase();
  setOnline(false);
});
afterEach(async () => {
  await new CaptureQueueStore().wipe();
  vi.restoreAllMocks();
});

describe('LazyCaptureQueue: the Hub web providers', () => {
  it('is the CAPTURE_SUBMITTER, the CAPTURE_QUEUE_VIEW and the CAPTURE_QUEUE_CONTROL, and looks empty before the queue code loads', () => {
    const facade = setup();
    expect(TestBed.inject(CAPTURE_SUBMITTER)).toBe(facade);
    expect(TestBed.inject(CAPTURE_QUEUE_VIEW)).toBe(facade);
    expect(TestBed.inject(CAPTURE_QUEUE_CONTROL)).toBe(facade);
    expect(facade.entries()).toEqual([]);
    expect(facade.count()).toBe(0);
    expect(facade.ownerConflict()).toBe(false);
    expect(facade.needsSignIn()).toBe(false);
  });

  it('loads and starts the queue when the idle callback runs, not before', async () => {
    let idle: (() => void) | null = null;
    const facade = setup((callback) => { idle = callback; });
    await TestBed.inject(ApplicationInitStatus).donePromise;
    expect(idle).not.toBeNull();
    const started = vi.spyOn(SaveSphereCaptureQueueService.prototype, 'start');
    expect(started).not.toHaveBeenCalled();
    (idle as unknown as () => void)();
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
    expect(await facade.load()).toBeInstanceOf(SaveSphereCaptureQueueService);
    expect(started).toHaveBeenCalledTimes(1);
  });

  it('a submit before the idle load waits for it, queues locally and shows the entry through the mirrored signals', async () => {
    const facade = setup();
    const answer = await facade.submit(draft(), []);
    expect(answer).toEqual({ queued: true, key: '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11', state: 'locally-saved' });
    expect(facade.count()).toBe(1);
    expect(facade.entries()[0]).toMatchObject({ label: 'hello world', state: 'locally-saved' });
    facade.discard('0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11');
    await vi.waitFor(() => expect(facade.count()).toBe(0));
  });

  it('refresh, readAll and wipe see the queue the share-target worker kept even though nothing loaded it yet (the sign-out check)', async () => {
    const facade = setup();
    expect(facade.count()).toBe(0);
    await new CaptureQueueStore().put(draft({ idempotencyKey: 'shared-key-0001', channel: 'share-pwa', text: 'from a share' }), [], null);
    await facade.refresh();
    expect(facade.count()).toBe(1);
    expect(await facade.readAll()).toEqual([expect.objectContaining({ draft: expect.objectContaining({ text: 'from a share' }) })]);
    await facade.wipe();
    expect(facade.count()).toBe(0);
  });
});
