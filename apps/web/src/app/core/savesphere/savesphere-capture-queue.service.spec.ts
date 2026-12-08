import 'fake-indexeddb/auto';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HUB_ADMIN } from '../hub/hub-admin.token';
import { createUnavailableHubAdmin } from '../hub/unavailable-hub-admin.adapter';
import { PlatformService } from '../platform/platform.service';
import { isCaptureQueued, type CaptureDraft } from './savesphere-capture';
import { CAPTURE_QUEUE_VIEW } from './savesphere-capture-queue';
import {
  CAPTURE_OTHER_OWNER_MESSAGE, CAPTURE_QUEUE_FULL_MESSAGE, CAPTURE_TOO_LARGE_OFFLINE_MESSAGE, SAVESPHERE_CAPTURE_QUEUE_PROVIDERS, SaveSphereCaptureQueueService, ownerTagOf,
} from './savesphere-capture-queue.service';
import { CAPTURE_QUEUE_BYTES_MAX, CaptureQueueStore, wipeSaveSphereCaptureDatabase } from './savesphere-capture-queue-store';
import { CAPTURE_SUBMITTER } from './savesphere-capture-submitter';
import { SaveSphereError } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';
import { createFakeSaveSpherePort } from './testing/fake-savesphere-port';

const KEY = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11';
const draft = (over: Partial<CaptureDraft> = {}): CaptureDraft => ({ idempotencyKey: KEY, channel: 'quick', clientAt: '2026-12-08T10:00:00.000Z', text: 'hello world', ...over });
const hubError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { name: 'HubApiError', status });
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const setOnline = (value: boolean): void => { Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => value }); };

function setup(options: { ownerId?: string; session?: () => Promise<unknown>; port?: Parameters<typeof createFakeSaveSpherePort>[0] } = {}) {
  TestBed.resetTestingModule();
  const port = createFakeSaveSpherePort(options.port ?? {});
  const currentSession = vi.fn(options.session ?? (async () => ({ owner: { ownerId: options.ownerId ?? 'owner-1' } })));
  TestBed.configureTestingModule({
    providers: [
      { provide: SAVESPHERE, useValue: port },
      { provide: HUB_ADMIN, useValue: { ...createUnavailableHubAdmin(), currentSession } },
      { provide: PlatformService, useValue: { hostKind: 'hub-web' } },
    ],
  });
  return { service: TestBed.inject(SaveSphereCaptureQueueService), port, currentSession };
}

beforeEach(async () => {
  await wipeSaveSphereCaptureDatabase();
  setOnline(true);
});
afterEach(async () => {
  await new CaptureQueueStore().wipe();
  vi.restoreAllMocks();
});

describe('SaveSphereCaptureQueueService: the submitter', () => {
  it('acknowledges locally in well under 200 ms with `locally saved`, before anything is sent', async () => {
    const { service, port } = setup({ port: { capture: vi.fn(() => new Promise(() => undefined)) } });
    const started = performance.now();
    const answer = await service.submit(draft(), []);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(200);
    expect(isCaptureQueued(answer)).toBe(true);
    expect(answer).toEqual({ queued: true, key: KEY, state: 'locally-saved' });
    expect(service.entries()).toEqual([expect.objectContaining({ key: KEY, label: 'hello world', kind: 'Text', state: 'locally-saved', reason: null })]);
  });

  it('uploads in the background with the same key and the entry leaves the queue when the Hub answers', async () => {
    const { service, port } = setup();
    await service.submit(draft(), []);
    await vi.waitFor(() => expect(port.capture).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(service.entries()).toEqual([]));
    expect((port.capture as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ idempotencyKey: KEY, channel: 'quick', text: 'hello world' });
    expect(service.saved()).toBe(1);
  });

  it('queues files, shows their kind and bytes, and uploads them before the capture', async () => {
    const order: string[] = [];
    const { service, port } = setup({
      port: {
        uploadFile: vi.fn(async (f: File) => { order.push(`upload:${f.name}`); return { uploadId: `up-${f.name}`, sha256: 'a'.repeat(64), size: f.size }; }),
        capture: vi.fn(async (e: { idempotencyKey: string }) => { order.push('capture'); return { itemId: 'i', key: e.idempotencyKey, channel: 'quick', outcome: 'created', duplicate: false }; }),
      },
    });
    setOnline(false);
    await service.submit(draft({ text: undefined }), [new File(['abc'], 'a.txt'), new File(['de'], 'b.txt')]);
    expect(service.entries()[0]).toMatchObject({ kind: '2 files', label: 'a.txt', bytes: 5, state: 'locally-saved' });
    setOnline(true);
    await service.kick();
    await vi.waitFor(() => expect(service.entries()).toEqual([]));
    expect(order).toEqual(['upload:a.txt', 'upload:b.txt', 'capture']);
    expect(port.uploadFile).toHaveBeenCalledTimes(2);
  });

  it('keeps the capture while offline (no request), then sends it with the same key when the browser is back', async () => {
    const { service, port } = setup();
    setOnline(false);
    const answer = await service.submit(draft(), []);
    expect(isCaptureQueued(answer)).toBe(true);
    await settle();
    expect(port.capture).not.toHaveBeenCalled();
    expect(service.entries()).toHaveLength(1);
    setOnline(true);
    await service.kick();
    await vi.waitFor(() => expect(port.capture).toHaveBeenCalledTimes(1));
    expect(service.entries()).toEqual([]);
  });

  it('a retry of the same draft makes no second entry', async () => {
    const { service } = setup({ port: { capture: vi.fn(() => new Promise(() => undefined)) } });
    setOnline(false);
    await service.submit(draft(), []);
    await service.submit(draft(), []);
    expect(service.entries()).toHaveLength(1);
  });

  it('rejects an empty capture and too many files with a fixed sentence and queues nothing', async () => {
    const { service } = setup();
    await expect(service.submit(draft({ text: undefined }), [])).rejects.toBeInstanceOf(SaveSphereError);
    await expect(service.submit(draft(), Array.from({ length: 51 }, (_, i) => new File(['x'], `f${i}`)))).rejects.toMatchObject({ kind: 'rejected' });
    expect(service.entries()).toEqual([]);
  });

  it('says so when the browser has no room left, and keeps nothing', async () => {
    const { service } = setup();
    const original = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'captures') throw new DOMException('full', 'QuotaExceededError');
      return original.apply(this, args);
    });
    await expect(service.submit(draft(), [])).rejects.toMatchObject({ kind: 'rejected', message: CAPTURE_QUEUE_FULL_MESSAGE });
    expect(service.entries()).toEqual([]);
  });

  it('sends a capture that is too large to keep directly while online, and refuses it offline', async () => {
    const { service, port } = setup();
    const big = new File(['x'], 'big.bin');
    Object.defineProperty(big, 'size', { value: CAPTURE_QUEUE_BYTES_MAX + 1 });
    const direct = await service.submit(draft({ text: undefined }), [big]);
    expect(isCaptureQueued(direct)).toBe(false);
    expect(port.uploadFile).toHaveBeenCalledTimes(1);
    expect(service.entries()).toEqual([]);

    setOnline(false);
    await expect(service.submit(draft({ text: undefined, idempotencyKey: 'other-key-0001' }), [big])).rejects.toMatchObject({ kind: 'too-large', message: CAPTURE_TOO_LARGE_OFFLINE_MESSAGE });
  });
});

describe('SaveSphereCaptureQueueService: the view', () => {
  it('Retry sends a failed entry again with its key, and Discard removes it', async () => {
    const { service, port } = setup({ port: { capture: vi.fn(async () => { throw hubError(400); }) } });
    await service.submit(draft(), []);
    await vi.waitFor(() => expect(service.entries()[0]?.state).toBe('failed'));
    expect(service.entries()[0]).toMatchObject({ reason: expect.stringContaining('refused'), attempts: 1 });

    (port.capture as ReturnType<typeof vi.fn>).mockImplementation(async (e: { idempotencyKey: string }) => ({ itemId: 'i', key: e.idempotencyKey, channel: 'quick', outcome: 'created', duplicate: false }));
    service.retry(KEY);
    await vi.waitFor(() => expect(service.entries()).toEqual([]));
    expect((port.capture as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0].idempotencyKey)).toEqual([KEY, KEY]);

    (port.capture as ReturnType<typeof vi.fn>).mockImplementation(async () => { throw hubError(400); });
    await service.submit(draft({ idempotencyKey: 'other-key-0001' }), []);
    await vi.waitFor(() => expect(service.entries()[0]?.state).toBe('failed'));
    service.discard('other-key-0001');
    await vi.waitFor(() => expect(service.entries()).toEqual([]));
  });

  it('is the CAPTURE_QUEUE_VIEW and the CAPTURE_SUBMITTER of the Hub web providers', () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: SAVESPHERE, useValue: createFakeSaveSpherePort() },
        { provide: HUB_ADMIN, useValue: createUnavailableHubAdmin() },
        { provide: PlatformService, useValue: { hostKind: 'hub-web' } },
        ...SAVESPHERE_CAPTURE_QUEUE_PROVIDERS,
      ],
    });
    const service = TestBed.inject(SaveSphereCaptureQueueService);
    expect(TestBed.inject(CAPTURE_SUBMITTER)).toBe(service);
    expect(TestBed.inject(CAPTURE_QUEUE_VIEW)).toBe(service);
  });
});

describe('SaveSphereCaptureQueueService: the owner', () => {
  it('binds the queue to the hash of the owner, never the id, and claims what the worker kept', async () => {
    const { service } = setup({ port: { capture: vi.fn(async () => { throw hubError(503); }) } });
    setOnline(false);
    await service.submit(draft(), []);
    // A share the worker kept (no owner yet) is in the same queue.
    const store = new CaptureQueueStore();
    await store.put(draft({ idempotencyKey: 'shared-key-0001', channel: 'share-pwa', text: 'from a share' }), [], null);
    setOnline(true);
    await service.kick();
    await settle();
    const tag = await ownerTagOf('owner-1');
    expect(tag).toMatch(/^[0-9a-f]{32}$/);
    expect(tag).not.toContain('owner');
    // The Hub is failing, so both entries wait; both now belong to the signed-in owner.
    expect((await store.listMeta()).map((m) => [m.channel, m.owner])).toEqual([['quick', tag], ['share-pwa', tag]]);
    expect(service.ownerBinding()).toBe(tag);
    expect(service.entries()).toHaveLength(2);
  });

  it('forgets the binding once the queue is empty (there is nothing left to protect)', async () => {
    const { service } = setup();
    await service.submit(draft(), []);
    await vi.waitFor(() => expect(service.entries()).toEqual([]));
    expect(service.ownerBinding()).toBeNull();
  });

  it('holds the queue when a different owner signs in: nothing is sent or deleted until they export or discard it', async () => {
    const { service, port } = setup({ ownerId: 'owner-2' });
    setOnline(false);
    const store = new CaptureQueueStore();
    await store.put(draft({ text: 'belongs to owner 1' }), [], await ownerTagOf('owner-1'));
    await service.refresh();
    expect(service.entries()).toHaveLength(1);
    setOnline(true);
    await service.kick();
    await settle();
    expect(service.ownerConflict()).toBe(true);
    expect(port.capture).not.toHaveBeenCalled();
    expect(service.entries()).toHaveLength(1);
    expect(await store.listMeta()).toHaveLength(1);
    // The old owner's captures can still be read for "Export as a file".
    expect((await service.readAll())[0]?.draft.text).toBe('belongs to owner 1');
    // A new capture is refused rather than filed under the wrong owner.
    await expect(service.submit(draft({ idempotencyKey: '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b12', text: 'new' }), [])).rejects.toMatchObject({ message: CAPTURE_OTHER_OWNER_MESSAGE });
    expect(await store.listMeta()).toHaveLength(1);
  });

  it('discarding for a different owner wipes the old queue and the new owner resumes with an empty one', async () => {
    const { service, port } = setup({ ownerId: 'owner-2' });
    setOnline(false);
    const store = new CaptureQueueStore();
    await store.put(draft({ text: 'belongs to owner 1' }), [], await ownerTagOf('owner-1'));
    await service.refresh();
    setOnline(true);
    await service.kick();
    expect(service.ownerConflict()).toBe(true);
    await service.wipe();
    await service.resumeAfterOwnerChange();
    await settle();
    expect(service.ownerConflict()).toBe(false);
    expect(service.entries()).toEqual([]);
    expect(port.capture).not.toHaveBeenCalled();
    const answer = await service.submit(draft({ text: 'owner 2 capture' }), []);
    expect(isCaptureQueued(answer)).toBe(true);
    await vi.waitFor(() => expect(port.capture).toHaveBeenCalledTimes(1));
    expect((port.capture as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ text: 'owner 2 capture' });
  });

  it('keeps the queue on a 401 and resumes for the same owner when they sign in again', async () => {
    let signedIn = false;
    const { service, port } = setup({ session: async () => { if (!signedIn) throw hubError(401); return { owner: { ownerId: 'owner-1' } }; } });
    await service.submit(draft(), []);
    await settle();
    expect(service.needsSignIn()).toBe(true);
    expect(port.capture).not.toHaveBeenCalled();
    expect(service.entries()).toHaveLength(1);
    expect(service.entries()[0]).toMatchObject({ state: 'locally-saved', attempts: 0 });

    signedIn = true;
    await service.kick();
    await vi.waitFor(() => expect(service.entries()).toEqual([]));
    expect(service.needsSignIn()).toBe(false);
    expect(port.capture).toHaveBeenCalledTimes(1);
  });

  it('a 401 on the upload keeps the queue and marks it as needing sign-in', async () => {
    const { service, port } = setup({ port: { capture: vi.fn(async () => { throw hubError(401); }) } });
    await service.submit(draft(), []);
    await vi.waitFor(() => expect(service.needsSignIn()).toBe(true));
    expect(service.entries()).toHaveLength(1);
    expect((port.capture as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });
});

describe('SaveSphereCaptureQueueService: what the sign-out flow uses', () => {
  it('wipe() empties the queue and its owner binding; readAll() unseals the entries and their files', async () => {
    const { service } = setup();
    setOnline(false);
    await service.submit(draft({ title: 'Export me' }), [new File(['payload'], 'p.txt', { type: 'text/plain' })]);
    const all = await service.readAll();
    expect(all).toHaveLength(1);
    expect(all[0]!.draft).toMatchObject({ idempotencyKey: KEY, title: 'Export me', text: 'hello world' });
    expect(all[0]!.files[0]).toMatchObject({ name: 'p.txt', type: 'text/plain', size: 7 });
    expect(await all[0]!.files[0]!.file?.text()).toBe('payload');

    await service.wipe();
    expect(service.entries()).toEqual([]);
    expect(service.ownerBinding()).toBeNull();
    expect(await new CaptureQueueStore().listMeta()).toEqual([]);
    expect(await service.readAll()).toEqual([]);
  });

  it('uploadNow() ignores the backoff and answers what is left', async () => {
    let up = false;
    const { service } = setup({ port: { capture: vi.fn(async (e: { idempotencyKey: string }) => { if (!up) throw hubError(503); return { itemId: 'i', key: e.idempotencyKey, channel: 'quick', outcome: 'created', duplicate: false }; }) } });
    await service.submit(draft(), []);
    await vi.waitFor(() => expect(service.entries()[0]?.attempts).toBe(1));
    up = true;
    expect(await service.uploadNow()).toMatchObject({ remaining: 0 });
  });
});
