import { DOCUMENT } from '@angular/common';
import { EnvironmentInjector, Injectable, Injector, computed, inject, provideAppInitializer, signal, type EnvironmentProviders, type Provider } from '@angular/core';
import type { CaptureQueueFailure } from '@dude/savesphere/capture-queue';
import { reduceCaptureQueue } from '@dude/savesphere/capture-queue';
import { HUB_ADMIN } from '../hub/hub-admin.token';
import {
  CAPTURE_LIMITS, CAPTURE_OFFLINE_MESSAGE, EMPTY_CAPTURE_MESSAGE, type CaptureDraft, type CaptureQueued, type CaptureSubmitOptions, type CaptureSubmitResult, type CaptureSubmitter,
} from './savesphere-capture';
import {
  CAPTURE_FAILURE_MESSAGES, CAPTURE_QUEUE_CONTROL, CAPTURE_QUEUE_VIEW, describeCaptureKind, describeCaptureLabel, type CaptureQueueControl, type CaptureQueueEntry, type CaptureQueueView, type QueuedCaptureContent,
} from './savesphere-capture-queue';
import { CaptureQueueRunner, RUNNER_BUSY, type DrainResult } from './savesphere-capture-queue-runner';
import {
  CAPTURE_QUEUE_BYTES_MAX, CaptureQueueStorageError, CaptureQueueStore, statusOf, type CaptureMeta, type CapturePayload,
} from './savesphere-capture-queue-store';
import { CAPTURE_SUBMITTER, PortCaptureSubmitter } from './savesphere-capture-submitter';
import { SaveSphereError } from './savesphere.port';
import { mapSaveSphereError } from './savesphere-errors';
import { SaveSphereInboxStore } from './savesphere-inbox.store';
import { SAVESPHERE } from './savesphere.token';

/** The lock every tab of this browser asks for before it runs the queue: one runner at a time (PD-187). */
export const CAPTURE_RUNNER_LOCK = 'dude:savesphere-capture-runner';
const CHANNEL_NAME = 'dude:savesphere-capture';
/** When the owner cannot be resolved (the Hub is not answering), look again after this long. */
const OWNER_RETRY_MS = 30_000;

export const CAPTURE_QUEUE_FULL_MESSAGE = 'This browser has no room left to keep the capture, so nothing was saved. Free some space and try again.';
export const CAPTURE_QUEUE_UNSUPPORTED_MESSAGE = 'This browser cannot keep captures for later, so nothing was saved while you are offline.';
export const CAPTURE_TOO_LARGE_OFFLINE_MESSAGE = 'You are offline and these files are too large to keep for later (100 MiB at most). Nothing was saved; send them when you are back online.';

/** The hash tag of an owner id (SHA-256, hex, first 32 characters): the queue never stores the id itself. */
export async function ownerTagOf(ownerId: string, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(`dude:savesphere-capture:owner:${ownerId}`));
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

export type { QueuedCaptureContent };

export const CAPTURE_OTHER_OWNER_MESSAGE = 'Captures from another account are waiting in this browser. Export or discard them first; nothing was saved.';

/**
 * The Hub web build's capture queue (32-SS3, Milestone 900; PD-184, PD-187): the `CAPTURE_SUBMITTER` and the `CAPTURE_QUEUE_VIEW` of this build. A surface's `submit` writes the capture into the
 * encrypted, durable queue (`savesphere-capture-queue-store.ts`) and answers `locally saved` at once (well under 200 ms: one IndexedDB transaction, no network); the runner
 * (`savesphere-capture-queue-runner.ts`) uploads it when the browser is online, on start-up, when the tab becomes visible, on `online`, after a backoff and on Retry or Upload now. The captures the share
 * target worker kept are the same entries: this service claims them for the signed-in owner and uploads them.
 *
 * Owner (PD-187): every claimed entry carries the hash of the owner it belongs to. A 401 keeps the queue (`needsSignIn`), and the same owner signing in again resumes it; a different owner holds it
 * (`ownerConflict`, Milestone 900 part B: nothing uploads or is deleted until the owner exports or discards it); entries older than 30 days are dropped. `wipe()` and `ownerBinding` are what the sign-out flow uses; `readAll()` unseals the queue for "Export as a file" and `uploadNow()` is
 * "Upload now".
 *
 * A capture that is too large to keep (over 100 MiB of files) is sent directly while online (a plain `PortCaptureSubmitter`), and refused offline. Where IndexedDB or WebCrypto is missing the same
 * direct path is used while online. No capture content is ever logged, and every sentence shown is fixed text.
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereCaptureQueueService implements CaptureSubmitter, CaptureQueueView, CaptureQueueControl {
  private readonly port = inject(SAVESPHERE);
  private readonly admin = inject(HUB_ADMIN);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly direct = new PortCaptureSubmitter(this.port);
  private readonly store = new CaptureQueueStore();
  private readonly labels = new Map<string, { label: string; kind: string }>();

  readonly available: boolean = this.port.available && this.port.capabilities.inbox;

  private readonly entriesState = signal<readonly CaptureQueueEntry[]>([]);
  private readonly ownerState = signal<string | null>(null);
  private readonly needsSignInState = signal(false);
  private readonly onlineState = signal(this.isOnline());
  private readonly runningState = signal(false);
  private readonly savedState = signal(0);
  private readonly ownerConflictState = signal(false);

  /** The queue, oldest first (the Waiting-to-upload section). */
  readonly entries = this.entriesState.asReadonly();
  /** Captures that have not reached the Hub (failed ones included). */
  readonly count = computed(() => this.entriesState().length);
  /** How many are not `failed`, so still going to upload. */
  readonly waiting = computed(() => this.entriesState().filter((entry) => entry.state !== 'failed').length);
  /** The hash tag of the owner this queue belongs to, or null while it is empty or unclaimed. The sign-out flow compares it with the owner signing in. */
  readonly ownerBinding = this.ownerState.asReadonly();
  /** True after a 401: the queue is kept and uploads resume when the same owner signs in again. */
  readonly needsSignIn = this.needsSignInState.asReadonly();
  /**
   * True while the queue holds captures of a DIFFERENT owner than the one signed in (PD-187): nothing uploads (one owner's queue is never sent as another), nothing is deleted, and the Hub web
   * overlay offers Export as a file or Discard before this owner's session does anything with it.
   */
  readonly ownerConflict = this.ownerConflictState.asReadonly();
  readonly online = this.onlineState.asReadonly();
  readonly running = this.runningState.asReadonly();
  /** Counts captures that reached the Hub since this page loaded (a trigger for views that list Hub items). */
  readonly saved = this.savedState.asReadonly();

  private readonly runner = new CaptureQueueRunner({
    store: this.store,
    port: this.port,
    now: () => Date.now(),
    online: () => this.isOnline(),
    random: () => Math.random(),
    exclusive: (fn) => this.exclusively(fn),
    onChange: () => void this.refresh(),
    onSaved: () => {
      this.savedState.update((n) => n + 1);
      this.refreshInbox();
    },
  });

  private started = false;
  /** The owner was resolved and the queue bound to them in this page; reset by a 401 so the next pass looks again (the owner may have signed in as someone else). */
  private ownerReady = false;
  private wake: ReturnType<typeof setTimeout> | null = null;
  private channel: BroadcastChannel | null = null;

  // ---- Start-up --------------------------------------------------------------------------------------------------------------------------------

  /** Loads the queue, listens for the browser coming back and the tab coming forward, and drains. Safe to call more than once. Inert where SaveSphere capture does not exist. */
  start(): void {
    if (this.started || !this.available || !this.store.supported) return;
    this.started = true;
    const view = this.document.defaultView;
    view?.addEventListener('online', () => {
      this.onlineState.set(true);
      void this.kick();
    });
    view?.addEventListener('offline', () => this.onlineState.set(false));
    this.document.addEventListener('visibilitychange', () => {
      if (this.document.visibilityState === 'visible') void this.kick();
    });
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(CHANNEL_NAME);
      this.channel.onmessage = () => void this.refresh();
    }
    void this.store.purgeExpired().catch(() => undefined).then(() => this.refresh()).then(() => this.kick());
  }

  // ---- The submitter ---------------------------------------------------------------------------------------------------------------------------

  /**
   * Keeps the capture and answers at once (`locally saved`). Rejects only with `SaveSphereError`: an empty capture, too many files, no room left in this browser, or (offline) too large or
   * unsupported to keep. A retry of the same draft with the same key finds the entry already queued and makes no second one.
   */
  async submit(draft: CaptureDraft, files: readonly File[], options: CaptureSubmitOptions = {}): Promise<CaptureSubmitResult> {
    if (draft.text === undefined && draft.url === undefined && files.length === 0) throw new SaveSphereError('rejected', EMPTY_CAPTURE_MESSAGE);
    if (this.ownerConflictState()) throw new SaveSphereError('rejected', CAPTURE_OTHER_OWNER_MESSAGE);
    if (files.length > CAPTURE_LIMITS.files) throw new SaveSphereError('rejected', 'At most 50 files can be captured at once.');
    const bytes = files.reduce((sum, file) => sum + file.size, 0);
    if (bytes > CAPTURE_QUEUE_BYTES_MAX) {
      if (!this.isOnline()) throw new SaveSphereError('too-large', CAPTURE_TOO_LARGE_OFFLINE_MESSAGE);
      return this.direct.submit(draft, files, options);
    }
    if (!this.store.supported) {
      if (!this.isOnline()) throw new SaveSphereError('unreachable', CAPTURE_OFFLINE_MESSAGE);
      return this.direct.submit(draft, files, options);
    }
    let meta: CaptureMeta;
    try {
      meta = await this.store.put(draft, files, this.ownerState());
    } catch (error) {
      if (error instanceof CaptureQueueStorageError && error.code === 'quota') throw new SaveSphereError('rejected', CAPTURE_QUEUE_FULL_MESSAGE, 'storage');
      // A browser that refuses IndexedDB (a private window, a policy) still sends directly while online.
      if (this.isOnline()) return this.direct.submit(draft, files, options);
      throw new SaveSphereError('rejected', CAPTURE_QUEUE_UNSUPPORTED_MESSAGE, 'storage');
    }
    this.show(meta, { draft, files: files.map((file) => file.name) });
    this.post();
    void this.kick();
    const queued: CaptureQueued = { queued: true, key: meta.key, state: 'locally-saved' };
    return queued;
  }

  // ---- The view --------------------------------------------------------------------------------------------------------------------------------

  /** Sends a `failed` entry again now (the owner pressed Retry). */
  retry(key: string): void {
    void this.retryAsync(key);
  }

  private async retryAsync(key: string): Promise<void> {
    const meta = (await this.store.listMeta()).find((candidate) => candidate.key === key);
    if (meta === undefined) return;
    const next = reduceCaptureQueue(statusOf(meta), { type: 'retry' });
    if (next !== null) await this.store.setStatus(key, next);
    await this.refresh();
    void this.kick(true);
  }

  /** Removes an entry and its files. Only ever called from the owner's explicit Discard. */
  discard(key: string): void {
    void this.store.remove(key).then(() => {
      this.labels.delete(key);
      return this.refresh();
    });
    this.post();
  }

  // ---- What the sign-out flow uses -------------------------------------------------------------------------------------------------------------

  /** "Upload now": a pass that ignores the backoff. Resolves how many entries are still in the queue afterwards. */
  async uploadNow(): Promise<{ readonly remaining: number; readonly result: DrainResult | null }> {
    const result = await this.kick(true);
    await this.refresh();
    return { remaining: this.entriesState().length, result: result ?? null };
  }

  /** Everything in the queue, unsealed, for "Export as a file". The files are real `File`s (null when one cannot be opened). */
  async readAll(): Promise<QueuedCaptureContent[]> {
    const out: QueuedCaptureContent[] = [];
    for (const meta of await this.store.listMeta()) {
      const payload = await this.store.readPayload(meta.key);
      if (payload === null) continue;
      const files = [];
      for (const [index, fileMeta] of payload.files.entries()) files.push({ ...fileMeta, file: await this.store.readFile(meta.key, index, fileMeta) });
      out.push({ draft: payload.draft, files });
    }
    return out;
  }

  /** Discards the whole queue and its key (sign-out's "Discard and sign out", Clear all data, a different owner). Never throws. */
  async wipe(): Promise<void> {
    if (this.wake !== null) clearTimeout(this.wake);
    this.wake = null;
    this.labels.clear();
    await this.store.wipe().catch(() => undefined);
    this.entriesState.set([]);
    this.ownerState.set(null);
    this.ownerConflictState.set(false);
    this.post();
  }

  /** After the owner discarded another account's captures: forget the conflict, bind the signed-in owner and resume uploading. */
  async resumeAfterOwnerChange(): Promise<void> {
    this.ownerConflictState.set(false);
    this.ownerReady = false;
    await this.refresh();
    void this.kick();
  }

  // ---- The runner ------------------------------------------------------------------------------------------------------------------------------

  /** Resolves the owner (once), claims unclaimed entries for them, and drains. Never throws. */
  async kick(force = false): Promise<DrainResult | undefined> {
    if (!this.available || !this.store.supported || !this.isOnline()) return undefined;
    try {
      if (!(await this.reconcileOwner())) return undefined;
      this.runningState.set(true);
      const result = await this.runner.drain({ force });
      this.needsSignInState.set(result.paused);
      if (result.paused) this.ownerReady = false;
      this.scheduleWake(result.nextWakeAt);
      await this.refresh();
      return result;
    } catch {
      return undefined;
    } finally {
      this.runningState.set(false);
    }
  }

  /**
   * Finds the signed-in owner, binds the queue to them and drops a queue that belongs to someone else. False when there is no owner to upload as (signed out, or the Hub is not answering): the
   * queue is kept untouched, `needsSignIn` is set for a 401, and another look is scheduled for a Hub that did not answer.
   */
  private async reconcileOwner(): Promise<boolean> {
    if (this.ownerReady) return true;
    let ownerId: string;
    try {
      ownerId = (await this.admin.currentSession()).owner.ownerId;
    } catch (error) {
      const signedOut = mapSaveSphereError(error).kind === 'unauthorized';
      this.needsSignInState.set(signedOut);
      if (!signedOut) this.scheduleWake(Date.now() + OWNER_RETRY_MS);
      return false;
    }
    const tag = await ownerTagOf(ownerId);
    // A queue that belongs to someone else is never sent as this owner and never deleted behind their back: it is held until Export or Discard (the overlay's prompt).
    if (await this.store.hasOtherOwner(tag)) {
      this.ownerConflictState.set(true);
      this.needsSignInState.set(false);
      await this.refresh();
      return false;
    }
    await this.store.bindOwner(tag);
    this.ownerState.set(tag);
    this.ownerReady = true;
    this.ownerConflictState.set(false);
    this.needsSignInState.set(false);
    return true;
  }

  private scheduleWake(at: number | null): void {
    if (this.wake !== null) clearTimeout(this.wake);
    this.wake = null;
    if (at === null) return;
    // setTimeout holds at most about 24 days; the cap is far below it. A wake in the past runs at once.
    this.wake = setTimeout(() => void this.kick(), Math.min(Math.max(0, at - Date.now()), 6 * 60 * 60 * 1000));
  }

  private async exclusively<T>(fn: () => Promise<T>): Promise<T | typeof RUNNER_BUSY> {
    const locks = (this.document.defaultView?.navigator as Navigator | undefined)?.locks;
    if (locks === undefined) return fn();
    return locks.request(CAPTURE_RUNNER_LOCK, { ifAvailable: true }, async (lock) => (lock === null ? RUNNER_BUSY : fn()));
  }

  private isOnline(): boolean {
    const nav = (this.document?.defaultView ?? globalThis).navigator as Navigator | undefined;
    return nav === undefined || nav.onLine !== false;
  }

  // ---- The entries -----------------------------------------------------------------------------------------------------------------------------

  /** Adds (or updates) one entry from what the surface just handed over, without reading the database. */
  private show(meta: CaptureMeta, content: { draft: CaptureDraft; files: readonly string[] }): void {
    this.labels.set(meta.key, { label: describeCaptureLabel(content.draft, content.files), kind: describeCaptureKind(content.draft, meta.fileCount) });
    this.entriesState.update((current) => [...current.filter((entry) => entry.key !== meta.key), this.toEntry(meta)].sort((a, b) => a.capturedAt.localeCompare(b.capturedAt)));
  }

  private toEntry(meta: CaptureMeta): CaptureQueueEntry {
    const known = this.labels.get(meta.key);
    return {
      key: meta.key,
      label: known?.label ?? 'Capture',
      kind: known?.kind ?? (meta.fileCount > 1 ? `${meta.fileCount} files` : meta.fileCount === 1 ? 'File' : 'Text'),
      state: meta.state,
      capturedAt: new Date(meta.createdAt).toISOString(),
      attempts: meta.attempts,
      reason: meta.failure === null ? null : CAPTURE_FAILURE_MESSAGES[meta.failure as CaptureQueueFailure],
      ...(meta.bytes > 0 ? { bytes: meta.bytes } : {}),
    };
  }

  /** Reads the queue again (labels are unsealed once per entry and kept in memory for this page only). */
  async refresh(): Promise<void> {
    if (!this.store.supported) return;
    try {
      const metas = await this.store.listMeta();
      for (const meta of metas) {
        if (this.labels.has(meta.key)) continue;
        const payload: CapturePayload | null = await this.store.readPayload(meta.key);
        if (payload !== null) this.labels.set(meta.key, { label: describeCaptureLabel(payload.draft, payload.files.map((file) => file.name)), kind: describeCaptureKind(payload.draft, payload.files.length) });
      }
      for (const key of [...this.labels.keys()]) if (!metas.some((meta) => meta.key === key)) this.labels.delete(key);
      this.entriesState.set(metas.map((meta) => this.toEntry(meta)));
      if (metas.length === 0) this.ownerState.set(null);
      else this.ownerState.update((current) => metas.find((meta) => meta.owner !== null)?.owner ?? current);
    } catch {
      // The view keeps what it had.
    }
  }

  /** Tells the other tabs of this browser the queue changed. */
  private post(): void {
    try {
      this.channel?.postMessage('changed');
    } catch {
      // best effort
    }
  }

  private refreshInbox(): void {
    // Looked up when needed: the inbox store is a root service of its own, and this service must not depend on it at construction.
    const inbox = this.injector.get(SaveSphereInboxStore, null);
    if (inbox === null || !inbox.available) return;
    void inbox.refreshCount();
    if (inbox.status() === 'loaded') void inbox.load(true);
  }
}

/**
 * The providers of the Hub web build (spread into `app.config.ts` only when `BUILD_HOST === 'hub'`): the queue is the `CAPTURE_SUBMITTER` and the `CAPTURE_QUEUE_VIEW`, and it starts with the app so
 * captures queued in an earlier session (or kept by the share-target worker) upload without the owner opening SaveSphere first. Every other build keeps the direct submitter and the empty view.
 */
export const SAVESPHERE_CAPTURE_QUEUE_PROVIDERS: ReadonlyArray<Provider | EnvironmentProviders> = [
  { provide: CAPTURE_SUBMITTER, useExisting: SaveSphereCaptureQueueService },
  { provide: CAPTURE_QUEUE_VIEW, useExisting: SaveSphereCaptureQueueService },
  { provide: CAPTURE_QUEUE_CONTROL, useExisting: SaveSphereCaptureQueueService },
  provideAppInitializer(() => {
    const queue = inject(EnvironmentInjector).get(SaveSphereCaptureQueueService);
    queue.start();
  }),
];
