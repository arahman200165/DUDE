import {
  NEW_CAPTURE_QUEUE_STATUS, isCaptureQueueExpired, type CaptureQueueFailure, type CaptureQueueState, type CaptureQueueStatus,
} from '@dude/savesphere/capture-queue';
import { openDatabase, promisifyRequest, promisifyTransaction } from '../storage/indexed-db';
import type { CaptureDraft } from './savesphere-capture';

/**
 * The durable, encrypted capture queue of the Hub web build (32-SS3, Milestone 900; PD-184, PD-187, the SaveSphere amendment of PD-053): its OWN IndexedDB, `dude:v1:savesphere-capture`, never
 * `dude:v1:savesphere-cache`. `local-only` (never synced, exported or in a backup), wiped by sign-out when the owner discards, by Clear all data, when a different owner signs in and after 30 days.
 *
 * Layout (version 1; the Hub worker's `hub-share-target.js` writes the same shape, and a spec keeps the two in step):
 * - `keys`: one record `{ id: 'queue', key }`, the per-browser, NON-EXTRACTABLE AES-GCM `CryptoKey` (it is structured-cloned into IndexedDB and never leaves it as bytes). Both the page and the worker
 *   create it if absent in a transaction that re-checks, so there is only one.
 * - `captures` (keyPath `key`, the idempotency key): the plain bookkeeping (state, attempts, next attempt, owner tag, counts) and `iv` + `data`, the AES-GCM sealed JSON payload (the draft, the file
 *   descriptions and the upload progress). No title, text, link, file name or remark is ever stored in the clear.
 * - `files` (keyPath `[key, index]`): each file's sealed bytes. The associated data binds a record to its slot (`capture:<key>:payload`, `capture:<key>:file:<index>`), so a record cannot be
 *   swapped for another.
 *
 * Each entry is tagged with the hash of the owner it belongs to (`owner`, null while unclaimed: the worker cannot know the owner). This file is persistence only: no network, no timers, no signals.
 */

export const SAVESPHERE_CAPTURE_DB_NAME = 'dude:v1:savesphere-capture';
const DB_VERSION = 1;
const KEY_ID = 'queue';
const MIB = 1024 * 1024;

/** One capture's files may not exceed this in total to be queued here (the worker's cap is the same). A larger one is sent directly while online. */
export const CAPTURE_QUEUE_BYTES_MAX = 100 * MIB;

export interface QueuedFileMeta {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly lastModified: number;
}

export interface UploadProgress {
  /** The Hub's session id for this file. */
  uploadId: string;
  /** The upload finished: a retry does not send the bytes again. */
  complete: boolean;
}

/** The sealed part of a record. */
export interface CapturePayload {
  v: 1;
  draft: CaptureDraft;
  files: QueuedFileMeta[];
  uploads: Array<UploadProgress | null>;
}

/** The bookkeeping of a record (everything that is not sealed). */
export interface CaptureMeta {
  readonly key: string;
  readonly channel: string;
  readonly state: CaptureQueueState;
  /** The hash of the owner the entry belongs to; null until the signed-in owner claims it. */
  readonly owner: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly attempts: number;
  readonly nextAttemptAt: number | null;
  readonly failure: CaptureQueueFailure | null;
  readonly fileCount: number;
  readonly bytes: number;
}

interface CaptureRecord extends CaptureMeta {
  readonly v: 1;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly data: ArrayBuffer;
}

interface FileRecord {
  readonly key: string;
  readonly index: number;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly data: ArrayBuffer;
}

export type CaptureQueueStorageCode = 'quota' | 'unavailable';

/** The queue could not keep something: the browser is out of room (`quota`) or has no usable IndexedDB or WebCrypto (`unavailable`, a private window or an old browser). */
export class CaptureQueueStorageError extends Error {
  constructor(readonly code: CaptureQueueStorageCode, message: string) {
    super(message);
    this.name = 'CaptureQueueStorageError';
  }
}

export interface CaptureQueueStoreOptions {
  readonly crypto?: Crypto;
  readonly now?: () => number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isQuota = (error: unknown): boolean => typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'QuotaExceededError';

function toMeta(record: CaptureRecord): CaptureMeta {
  const { v: _v, iv: _iv, data: _data, ...meta } = record;
  return meta;
}

export const statusOf = (meta: Pick<CaptureMeta, 'state' | 'attempts' | 'nextAttemptAt' | 'failure'>): CaptureQueueStatus => ({
  state: meta.state, attempts: meta.attempts, nextAttemptAt: meta.nextAttemptAt, failure: meta.failure,
});

export class CaptureQueueStore {
  private readonly crypto: Crypto;
  private readonly now: () => number;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private keyPromise: Promise<CryptoKey> | null = null;

  constructor(options: CaptureQueueStoreOptions = {}) {
    this.crypto = options.crypto ?? globalThis.crypto;
    this.now = options.now ?? Date.now;
  }

  /** False where the browser has no IndexedDB or WebCrypto (the queue is then not used and a capture is sent directly). */
  get supported(): boolean {
    return typeof indexedDB !== 'undefined' && this.crypto?.subtle !== undefined;
  }

  // ---- Connection and key ----------------------------------------------------------------------------------------------------------------------

  private db(): Promise<IDBDatabase> {
    if (this.dbPromise === null) {
      if (!this.supported) return Promise.reject(new CaptureQueueStorageError('unavailable', 'This browser cannot keep captures for later.'));
      const opened = openDatabase(SAVESPHERE_CAPTURE_DB_NAME, DB_VERSION, (db) => {
        if (!db.objectStoreNames.contains('keys')) db.createObjectStore('keys', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('captures')) db.createObjectStore('captures', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: ['key', 'index'] });
      }).then((db) => {
        // Let a delete (a wipe in this or another tab) proceed instead of blocking on this handle; the key is read again from whatever database exists next.
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
          this.keyPromise = null;
        };
        return db;
      });
      opened.catch(() => {
        this.dbPromise = null;
      });
      this.dbPromise = opened;
    }
    return this.dbPromise;
  }

  private aesKey(): Promise<CryptoKey> {
    if (this.keyPromise === null) {
      const pending = this.loadOrCreateKey();
      pending.catch(() => {
        this.keyPromise = null;
      });
      this.keyPromise = pending;
    }
    return this.keyPromise;
  }

  private async loadOrCreateKey(): Promise<CryptoKey> {
    const db = await this.db();
    const existing = (await promisifyRequest(db.transaction('keys', 'readonly').objectStore('keys').get(KEY_ID))) as { key?: CryptoKey } | undefined;
    if (existing?.key !== undefined) return existing.key;
    const generated = await this.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    // Re-check inside the writing transaction: the share-target worker may have created the key meanwhile, and there must be exactly one.
    const tx = db.transaction('keys', 'readwrite');
    const store = tx.objectStore('keys');
    const current = (await promisifyRequest(store.get(KEY_ID))) as { key?: CryptoKey } | undefined;
    if (current?.key !== undefined) {
      await promisifyTransaction(tx);
      return current.key;
    }
    store.put({ id: KEY_ID, key: generated, createdAt: this.now() });
    await promisifyTransaction(tx);
    return generated;
  }

  private async seal(bytes: BufferSource, aad: string): Promise<{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }> {
    const key = await this.aesKey();
    const iv = this.crypto.getRandomValues(new Uint8Array(12));
    const data = await this.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(aad) }, key, bytes);
    return { iv, data };
  }

  private async open(record: { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }, aad: string): Promise<ArrayBuffer> {
    const key = await this.aesKey();
    return this.crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv, additionalData: encoder.encode(aad) }, key, record.data);
  }

  /** Storage errors from IndexedDB come back as `CaptureQueueStorageError` so callers never branch on DOM exception names. */
  private static storage(error: unknown): unknown {
    if (error instanceof CaptureQueueStorageError) return error;
    if (isQuota(error)) return new CaptureQueueStorageError('quota', 'This browser has no room left to keep the capture.');
    return error;
  }

  // ---- Writing ---------------------------------------------------------------------------------------------------------------------------------

  /**
   * Keeps a capture: the sealed payload and sealed files in one transaction, in the state `locally saved`. Idempotent on the draft's key: a second `put` of a key that is already queued changes
   * nothing and answers the existing entry (so a retry of the surface never makes two). Rejects with `CaptureQueueStorageError` when the browser is full or has no usable storage.
   */
  async put(draft: CaptureDraft, files: readonly File[], owner: string | null): Promise<CaptureMeta> {
    try {
      const db = await this.db();
      const existing = (await promisifyRequest(db.transaction('captures', 'readonly').objectStore('captures').get(draft.idempotencyKey))) as CaptureRecord | undefined;
      if (existing !== undefined) return toMeta(existing);
      const metas: QueuedFileMeta[] = [];
      const sealedFiles: FileRecord[] = [];
      let bytes = 0;
      for (const [index, file] of files.entries()) {
        const buffer = await file.arrayBuffer();
        bytes += buffer.byteLength;
        metas.push({ name: file.name, type: file.type, size: buffer.byteLength, lastModified: file.lastModified });
        sealedFiles.push({ key: draft.idempotencyKey, index, ...(await this.seal(buffer, `capture:${draft.idempotencyKey}:file:${index}`)) });
      }
      const payload: CapturePayload = { v: 1, draft, files: metas, uploads: metas.map(() => null) };
      const sealed = await this.seal(encoder.encode(JSON.stringify(payload)), `capture:${draft.idempotencyKey}:payload`);
      const now = this.now();
      const record: CaptureRecord = {
        key: draft.idempotencyKey, v: 1, channel: draft.channel, ...NEW_CAPTURE_QUEUE_STATUS, owner, createdAt: now, updatedAt: now, fileCount: metas.length, bytes, ...sealed,
      };
      const tx = db.transaction(['captures', 'files'], 'readwrite');
      const written = promisifyTransaction(tx);
      try {
        tx.objectStore('captures').put(record);
        for (const file of sealedFiles) tx.objectStore('files').put(file);
      } catch (error) {
        // All or nothing: a record without its files, or the reverse, is never left behind.
        tx.abort();
        await written.catch(() => undefined);
        throw error;
      }
      await written;
      return toMeta(record);
    } catch (error) {
      throw CaptureQueueStore.storage(error);
    }
  }

  /** Re-seals a record's payload (the upload progress changed). A record that is gone is left gone. */
  async savePayload(key: string, payload: CapturePayload): Promise<void> {
    try {
      const sealed = await this.seal(encoder.encode(JSON.stringify(payload)), `capture:${key}:payload`);
      const db = await this.db();
      const tx = db.transaction('captures', 'readwrite');
      const store = tx.objectStore('captures');
      const record = (await promisifyRequest(store.get(key))) as CaptureRecord | undefined;
      if (record !== undefined) store.put({ ...record, ...sealed, updatedAt: this.now() });
      await promisifyTransaction(tx);
    } catch (error) {
      throw CaptureQueueStore.storage(error);
    }
  }

  /** Stores a new status for a record (read, change, write in one transaction, so it cannot overwrite a concurrent payload save). Resolves the stored meta, or null when the record is gone. */
  async setStatus(key: string, status: CaptureQueueStatus): Promise<CaptureMeta | null> {
    const db = await this.db();
    const tx = db.transaction('captures', 'readwrite');
    const store = tx.objectStore('captures');
    const record = (await promisifyRequest(store.get(key))) as CaptureRecord | undefined;
    let next: CaptureRecord | null = null;
    if (record !== undefined) {
      next = { ...record, ...status, updatedAt: this.now() };
      store.put(next);
    }
    await promisifyTransaction(tx);
    return next === null ? null : toMeta(next);
  }

  // ---- Reading ---------------------------------------------------------------------------------------------------------------------------------

  /** Every entry's bookkeeping, oldest first. Nothing is unsealed. */
  async listMeta(): Promise<CaptureMeta[]> {
    const db = await this.db();
    const all = (await promisifyRequest(db.transaction('captures', 'readonly').objectStore('captures').getAll())) as CaptureRecord[];
    return all.map(toMeta).sort((a, b) => a.createdAt - b.createdAt || (a.key < b.key ? -1 : 1));
  }

  /** The unsealed payload, or null when the record is gone or cannot be opened (a different key, damaged data). */
  async readPayload(key: string): Promise<CapturePayload | null> {
    const db = await this.db();
    const record = (await promisifyRequest(db.transaction('captures', 'readonly').objectStore('captures').get(key))) as CaptureRecord | undefined;
    if (record === undefined) return null;
    try {
      const parsed = JSON.parse(decoder.decode(await this.open(record, `capture:${key}:payload`))) as CapturePayload;
      return parsed.v === 1 && parsed.draft !== undefined && Array.isArray(parsed.files) && Array.isArray(parsed.uploads) ? parsed : null;
    } catch {
      return null;
    }
  }

  /** One file as a `File` (name, media type and modified time from the payload), or null when it is gone or cannot be opened. */
  async readFile(key: string, index: number, meta: QueuedFileMeta): Promise<File | null> {
    const db = await this.db();
    const record = (await promisifyRequest(db.transaction('files', 'readonly').objectStore('files').get([key, index]))) as FileRecord | undefined;
    if (record === undefined) return null;
    try {
      const bytes = await this.open(record, `capture:${key}:file:${index}`);
      return new File([bytes], meta.name, { type: meta.type, lastModified: meta.lastModified });
    } catch {
      return null;
    }
  }

  // ---- Removing --------------------------------------------------------------------------------------------------------------------------------

  /** Removes an entry and its files (it reached the Hub, or the owner discarded it). */
  async remove(key: string): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(['captures', 'files'], 'readwrite');
    tx.objectStore('captures').delete(key);
    tx.objectStore('files').delete(IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]));
    await promisifyTransaction(tx);
  }

  /** Drops every entry older than 30 days (PD-187). Resolves the keys removed. */
  async purgeExpired(): Promise<string[]> {
    const now = this.now();
    const expired = (await this.listMeta()).filter((meta) => isCaptureQueueExpired(meta.createdAt, now));
    for (const meta of expired) await this.remove(meta.key);
    return expired.map((meta) => meta.key);
  }

  // ---- Owner -----------------------------------------------------------------------------------------------------------------------------------

  /**
   * Binds the queue to the signed-in owner (`owner` is the hash of their id). Entries nobody has claimed (the share-target worker cannot know the owner) become theirs. If any entry belongs to a
   * DIFFERENT owner the whole queue is wiped (PD-187: "wiped when a different owner signs in") and `wiped` is true.
   */
  async bindOwner(owner: string): Promise<{ readonly wiped: boolean; readonly claimed: number }> {
    const metas = await this.listMeta();
    if (metas.some((meta) => meta.owner !== null && meta.owner !== owner)) {
      await this.wipe();
      return { wiped: true, claimed: 0 };
    }
    const unclaimed = metas.filter((meta) => meta.owner === null);
    if (unclaimed.length === 0) return { wiped: false, claimed: 0 };
    const db = await this.db();
    const tx = db.transaction('captures', 'readwrite');
    const store = tx.objectStore('captures');
    for (const meta of unclaimed) {
      const record = (await promisifyRequest(store.get(meta.key))) as CaptureRecord | undefined;
      if (record !== undefined && record.owner === null) store.put({ ...record, owner });
    }
    await promisifyTransaction(tx);
    return { wiped: false, claimed: unclaimed.length };
  }

  /**
   * True when any entry belongs to an owner other than `owner` (the hash of the signed-in owner's id). Reads only: the sign-in flow asks this FIRST so it can offer Export or Discard before anything
   * is deleted or uploaded (PD-187), and calls `bindOwner` once the queue is empty of foreign entries or the owner chose to discard.
   */
  async hasOtherOwner(owner: string): Promise<boolean> {
    return (await this.listMeta()).some((meta) => meta.owner !== null && meta.owner !== owner);
  }

  /** The owner every claimed entry belongs to, or null when none is claimed (an empty queue or only unclaimed entries). */
  async ownerOf(): Promise<string | null> {
    return (await this.listMeta()).find((meta) => meta.owner !== null)?.owner ?? null;
  }

  // ---- Wiping ----------------------------------------------------------------------------------------------------------------------------------

  /** Empties the queue and deletes its database, key included. Idempotent and failure-tolerant; this store is usable again afterwards (it makes a new key). */
  async wipe(): Promise<void> {
    const pending = this.dbPromise;
    this.dbPromise = null;
    this.keyPromise = null;
    if (pending !== null) (await pending.catch(() => undefined))?.close();
    await wipeSaveSphereCaptureDatabase();
  }

  close(): void {
    const pending = this.dbPromise;
    this.dbPromise = null;
    this.keyPromise = null;
    void pending?.then((db) => db.close(), () => undefined);
  }
}

/**
 * Wipes the capture database: empties the stores first (so the data is gone even when another tab holds the database open and the delete has to wait), then deletes it. Idempotent, safe when the
 * database or IndexedDB does not exist, and it never throws. Called by Clear all data and by the queue's own wipe.
 */
export async function wipeSaveSphereCaptureDatabase(factory: IDBFactory | undefined = typeof indexedDB === 'undefined' ? undefined : indexedDB): Promise<void> {
  if (factory === undefined) return;
  try {
    // Only open what exists: opening an absent database would create it just to delete it again.
    const known = typeof factory.databases === 'function' ? await factory.databases().catch(() => undefined) : undefined;
    if (known === undefined || known.some((db) => db.name === SAVESPHERE_CAPTURE_DB_NAME)) {
      const db = await openDatabase(SAVESPHERE_CAPTURE_DB_NAME, DB_VERSION, () => undefined);
      try {
        const names = ['captures', 'files', 'keys'].filter((name) => db.objectStoreNames.contains(name));
        if (names.length > 0) {
          const tx = db.transaction(names, 'readwrite');
          for (const name of names) tx.objectStore(name).clear();
          await promisifyTransaction(tx);
        }
      } finally {
        db.close();
      }
    }
  } catch {
    // fall through to the delete
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const request = factory.deleteDatabase(SAVESPHERE_CAPTURE_DB_NAME);
      request.onsuccess = () => resolve();
      request.onblocked = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch {
    // nothing more to do
  }
}
