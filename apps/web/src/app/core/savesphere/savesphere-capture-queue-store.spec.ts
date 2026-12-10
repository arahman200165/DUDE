/// <reference types="node" />
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureDraft } from './savesphere-capture';
import {
  CaptureQueueStorageError, CaptureQueueStore, SAVESPHERE_CAPTURE_DB_NAME, statusOf, wipeSaveSphereCaptureDatabase, type CaptureMeta, type CapturePayload,
} from './savesphere-capture-queue-store';

const KEY = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11';
const draft = (over: Partial<CaptureDraft> = {}): CaptureDraft => ({ idempotencyKey: KEY, channel: 'quick', clientAt: '2026-12-08T10:00:00.000Z', text: 'Secret note body', title: 'Secret title', url: 'https://example.com/secret-path', ...over });
const file = (name: string, content: string, type = 'text/plain'): File => new File([content], name, { type, lastModified: 1_700_000_000_000 });

const rawDump = (): Promise<{ captures: unknown[]; files: unknown[]; keys: Array<{ id: string; key: CryptoKey }> }> =>
  new Promise((resolveDump, reject) => {
    const open = indexedDB.open(SAVESPHERE_CAPTURE_DB_NAME);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(['captures', 'files', 'keys']);
      const all = (name: string) => tx.objectStore(name).getAll();
      const captures = all('captures');
      const files = all('files');
      const keys = all('keys');
      tx.oncomplete = () => { db.close(); resolveDump({ captures: captures.result, files: files.result, keys: keys.result }); };
      tx.onerror = () => reject(tx.error);
    };
  });

/** Every byte a record holds, as text, so a spec can prove nothing readable was stored. */
const asText = (value: unknown): string =>
  JSON.stringify(value, (_k, v) => (v instanceof ArrayBuffer ? Array.from(new Uint8Array(v)) : ArrayBuffer.isView(v) ? Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) : v instanceof CryptoKey ? '[key]' : v));

let store: CaptureQueueStore;
let clock = 1_700_000_000_000;

beforeEach(async () => {
  await wipeSaveSphereCaptureDatabase();
  clock = 1_700_000_000_000;
  store = new CaptureQueueStore({ now: () => clock });
});
afterEach(async () => {
  await store.wipe();
});

describe('CaptureQueueStore: sealed at rest', () => {
  it('keeps a capture and its files so that no title, text, link, file name or byte is stored in the clear', async () => {
    await store.put(draft(), [file('Report 2026.pdf', 'PDF-BYTES-1234', 'application/pdf')], null);
    const dump = await rawDump();
    const text = asText(dump);
    for (const secret of ['Secret', 'secret-path', 'Report', '2026', 'example.com']) expect(text, secret).not.toContain(secret);
    // The bytes of the file are not there either (compared as a byte run).
    const plain = Array.from(new TextEncoder().encode('PDF-BYTES-1234')).join(',');
    expect(asText(dump.files)).not.toContain(plain);
    // The bookkeeping that is plain is only the state.
    expect(dump.captures[0]).toMatchObject({ key: KEY, v: 1, channel: 'quick', state: 'locally-saved', owner: null, attempts: 0, nextAttemptAt: null, failure: null, fileCount: 1, bytes: 14 });
  });

  it('seals with one per-browser, non-extractable AES-GCM key kept in the same database', async () => {
    await store.put(draft(), [], null);
    await store.put(draft({ idempotencyKey: 'other-key-0001' }), [], null);
    const { keys } = await rawDump();
    expect(keys).toHaveLength(1);
    expect(keys[0]!.id).toBe('queue');
    expect(keys[0]!.key.extractable).toBe(false);
    expect(keys[0]!.key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
  });

  it('opens what it sealed: payload, files (with name, type and time) and bookkeeping', async () => {
    const meta = await store.put(draft(), [file('a.txt', 'alpha'), file('b.bin', 'beta', 'application/octet-stream')], 'owner-tag');
    expect(meta).toMatchObject({ key: KEY, state: 'locally-saved', owner: 'owner-tag', fileCount: 2, bytes: 9, createdAt: clock });
    const payload = (await store.readPayload(KEY)) as CapturePayload;
    expect(payload.draft).toEqual(draft());
    expect(payload.files).toEqual([
      { name: 'a.txt', type: 'text/plain', size: 5, lastModified: 1_700_000_000_000 },
      { name: 'b.bin', type: 'application/octet-stream', size: 4, lastModified: 1_700_000_000_000 },
    ]);
    expect(payload.uploads).toEqual([null, null]);
    const opened = await store.readFile(KEY, 1, payload.files[1]!);
    expect(opened?.name).toBe('b.bin');
    expect(opened?.type).toBe('application/octet-stream');
    expect(await opened?.text()).toBe('beta');
    expect(await store.readFile(KEY, 5, payload.files[1]!)).toBeNull();
  });

  it('cannot be opened with another record in its place (the key and slot are the associated data)', async () => {
    await store.put(draft(), [file('a.txt', 'alpha')], null);
    await store.put(draft({ idempotencyKey: 'other-key-0001', text: 'other' }), [file('b.txt', 'beta')], null);
    // Move the first record's sealed payload under the second key by hand.
    const db = await new Promise<IDBDatabase>((res, rej) => { const o = indexedDB.open(SAVESPHERE_CAPTURE_DB_NAME); o.onsuccess = () => res(o.result); o.onerror = () => rej(o.error); });
    const tx = db.transaction('captures', 'readwrite');
    const store1 = tx.objectStore('captures');
    const first = await new Promise<any>((res) => { const g = store1.get(KEY); g.onsuccess = () => res(g.result); });
    store1.put({ ...first, key: 'other-key-0001' });
    await new Promise<void>((res) => { tx.oncomplete = () => res(); });
    db.close();
    expect(await store.readPayload('other-key-0001')).toBeNull();
  });

  it('is idempotent on the key: a second put changes nothing and answers the existing entry', async () => {
    const first = await store.put(draft(), [], null);
    clock += 5_000;
    const second = await store.put(draft({ text: 'changed' }), [], 'someone');
    expect(second).toEqual(first);
    expect(await store.listMeta()).toHaveLength(1);
    expect((await store.readPayload(KEY))?.draft.text).toBe('Secret note body');
  });
});

describe('CaptureQueueStore: state, payload and removal', () => {
  it('lists oldest first and keeps status changes and re-sealed payloads without touching each other', async () => {
    await store.put(draft({ idempotencyKey: 'key-b-0000001' }), [], null);
    clock += 1000;
    await store.put(draft({ idempotencyKey: 'key-a-0000001' }), [file('a.txt', 'x')], null);
    expect((await store.listMeta()).map((m) => m.key)).toEqual(['key-b-0000001', 'key-a-0000001']);

    const payload = (await store.readPayload('key-a-0000001')) as CapturePayload;
    payload.uploads[0] = { uploadId: 'up-1', complete: false };
    await store.savePayload('key-a-0000001', payload);
    const moved = await store.setStatus('key-a-0000001', { state: 'pending-upload', attempts: 2, nextAttemptAt: clock + 10, failure: null });
    expect(moved).toMatchObject({ state: 'pending-upload', attempts: 2, nextAttemptAt: clock + 10 });
    expect((await store.readPayload('key-a-0000001'))?.uploads[0]).toEqual({ uploadId: 'up-1', complete: false });
    expect(statusOf((await store.listMeta())[1] as CaptureMeta)).toEqual({ state: 'pending-upload', attempts: 2, nextAttemptAt: clock + 10, failure: null });
    expect(await store.setStatus('gone', { state: 'failed', attempts: 1, nextAttemptAt: null, failure: 'refused' })).toBeNull();
  });

  it('removes an entry with all of its files', async () => {
    await store.put(draft(), [file('a.txt', 'x'), file('b.txt', 'y')], null);
    await store.remove(KEY);
    const dump = await rawDump();
    expect(dump.captures).toEqual([]);
    expect(dump.files).toEqual([]);
    await store.remove(KEY);
  });

  it('drops entries after 30 days and keeps younger ones', async () => {
    await store.put(draft({ idempotencyKey: 'old-key-000001' }), [], null);
    clock += 29 * 24 * 3600 * 1000;
    await store.put(draft({ idempotencyKey: 'new-key-000001' }), [], null);
    clock += 2 * 24 * 3600 * 1000;
    expect(await store.purgeExpired()).toEqual(['old-key-000001']);
    expect((await store.listMeta()).map((m) => m.key)).toEqual(['new-key-000001']);
  });

  it('reports a damaged record as unopenable instead of throwing', async () => {
    await store.put(draft(), [], null);
    // A new store after the database was recreated has another key: the old record cannot be opened.
    const db = await new Promise<IDBDatabase>((res, rej) => { const o = indexedDB.open(SAVESPHERE_CAPTURE_DB_NAME); o.onsuccess = () => res(o.result); o.onerror = () => rej(o.error); });
    const tx = db.transaction('keys', 'readwrite');
    tx.objectStore('keys').clear();
    await new Promise<void>((res) => { tx.oncomplete = () => res(); });
    db.close();
    const other = new CaptureQueueStore();
    expect(await other.readPayload(KEY)).toBeNull();
    other.close();
  });
});

describe('CaptureQueueStore: owner', () => {
  it('claims unclaimed entries for the signed-in owner and keeps their own', async () => {
    await store.put(draft({ idempotencyKey: 'key-a-0000001' }), [], null);
    await store.put(draft({ idempotencyKey: 'key-b-0000001' }), [], 'tag-1');
    expect(await store.bindOwner('tag-1')).toEqual({ wiped: false, claimed: 1 });
    expect((await store.listMeta()).map((m) => m.owner)).toEqual(['tag-1', 'tag-1']);
    expect(await store.ownerOf()).toBe('tag-1');
    expect(await store.bindOwner('tag-1')).toEqual({ wiped: false, claimed: 0 });
  });

  it('wipes the whole queue, files and key included, when another owner signs in', async () => {
    await store.put(draft(), [file('a.txt', 'x')], 'tag-1');
    await store.put(draft({ idempotencyKey: 'key-b-0000001' }), [], null);
    expect(await store.bindOwner('tag-2')).toEqual({ wiped: true, claimed: 0 });
    expect(await store.listMeta()).toEqual([]);
    expect((await rawDump()).keys).toHaveLength(0);
  });

  it('wipe() deletes the database and the store is usable again with a fresh key', async () => {
    await store.put(draft(), [], null);
    await store.wipe();
    const known = await indexedDB.databases();
    expect(known.map((d) => d.name)).not.toContain(SAVESPHERE_CAPTURE_DB_NAME);
    await store.put(draft(), [], null);
    expect(await store.listMeta()).toHaveLength(1);
    expect((await store.readPayload(KEY))?.draft.text).toBe('Secret note body');
  });

  it('the wipe function is safe when there is nothing to wipe, and never creates the database', async () => {
    await wipeSaveSphereCaptureDatabase();
    await wipeSaveSphereCaptureDatabase();
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain(SAVESPHERE_CAPTURE_DB_NAME);
    await wipeSaveSphereCaptureDatabase(undefined);
  });
});

describe('CaptureQueueStore: failures', () => {
  it('turns a quota error into CaptureQueueStorageError(quota) and keeps nothing', async () => {
    await store.put(draft({ idempotencyKey: 'key-a-0000001' }), [], null);
    const original = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'files') throw new DOMException('full', 'QuotaExceededError');
      return original.apply(this, args);
    });
    await expect(store.put(draft(), [file('a.txt', 'x')], null)).rejects.toMatchObject({ name: 'CaptureQueueStorageError', code: 'quota' });
    spy.mockRestore();
    expect((await store.listMeta()).map((m) => m.key)).toEqual(['key-a-0000001']);
  });

  it('is unsupported without IndexedDB or WebCrypto, and says so', async () => {
    const noCrypto = new CaptureQueueStore({ crypto: {} as Crypto });
    expect(noCrypto.supported).toBe(false);
    await expect(noCrypto.put(draft(), [], null)).rejects.toBeInstanceOf(CaptureQueueStorageError);
  });
});

describe('the Hub worker writes the queue\'s own format (hub-share-target.js)', () => {
  const source = readFileSync(resolve(process.cwd(), 'apps/hub/web-static/hub-share-target.js'), 'utf8');
  const worker = (): any => {
    const self: any = { location: { origin: 'https://hub.test' }, crypto: globalThis.crypto, indexedDB };
    new Function('self', source)(self);
    return self.DudeDevToolsHubShareTarget;
  };

  it('a share kept by the worker is a normal, unclaimed entry the page opens, claims and removes', async () => {
    const w = worker();
    const parsed = w.parseShare([['title', 'Shared title'], ['text', 'Shared body https://example.com/p'], ['files', file('photo.png', 'PNGDATA', 'image/png')]]);
    const key: string = await w.storeShare(parsed.share, { now: () => clock });

    const [meta] = await store.listMeta();
    expect(meta).toMatchObject({ key, channel: 'share-pwa', state: 'locally-saved', owner: null, fileCount: 1, bytes: 7, attempts: 0, failure: null });
    const payload = (await store.readPayload(key)) as CapturePayload;
    expect(payload.draft).toEqual({ idempotencyKey: key, channel: 'share-pwa', clientAt: new Date(clock).toISOString(), title: 'Shared title', text: 'Shared body', url: 'https://example.com/p' });
    expect(payload.files).toEqual([{ name: 'photo.png', type: 'image/png', size: 7, lastModified: 1_700_000_000_000 }]);
    expect(await (await store.readFile(key, 0, payload.files[0]!))?.text()).toBe('PNGDATA');

    expect(await store.bindOwner('tag-1')).toEqual({ wiped: false, claimed: 1 });
    await store.remove(key);
    expect(await store.listMeta()).toEqual([]);
  });

  it('the page and the worker share one key whichever created it first', async () => {
    const w = worker();
    await w.storeShare(w.parseShare([['text', 'from the worker']]).share, { now: () => clock });
    await store.put(draft(), [], null);
    expect((await rawDump()).keys).toHaveLength(1);
    expect((await store.readPayload(KEY))?.draft.text).toBe('Secret note body');
    const [workerEntry] = (await store.listMeta()).filter((m) => m.channel === 'share-pwa');
    expect((await store.readPayload(workerEntry!.key))?.draft.text).toBe('from the worker');
  });

  it('uses the same database name and version as the queue', () => {
    const w = worker();
    expect(w.DB_NAME).toBe(SAVESPHERE_CAPTURE_DB_NAME);
    expect(w.DB_VERSION).toBe(1);
  });
});
