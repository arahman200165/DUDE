import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { HubApiError, HubProtocolError, UploadAbandonedError, isHubTransferredError, uploadFileResumable } from '@dude-devtools/api-client';
import type { UploadSource } from '@dude-devtools/api-client';
import { CAPTURE_BLOCK_MESSAGES, CAPTURE_METHODS, CAPTURE_PREVIEW_CHARS, WATCH_CAPTURE_METHODS, normalizeWatchPath } from '@dude-devtools/contracts';
import type {
  AgentSyncStatus, CaptureAgentMethod, CaptureAgentMethodMap, CaptureBlockReason, CaptureDraftParams, CaptureQueueEntry, CaptureQueueState, CaptureStatus, CaptureSubmitResult,
  WatchCaptureAgentMethod, WatchCaptureAgentMethodMap, WatchCaptureParams, WatchCaptureResult, WatchJournalRecord,
} from '@dude-devtools/contracts';
import type { SaveSphereCaptureEnvelope, SaveSphereCaptureResponse } from '@dude-devtools/contracts/hub';
import { withWorkDeviceSource } from '@dude-devtools/persistence';
import type { Db } from '@dude-devtools/sqlite-store';
import { HubManagerError } from '../../hub/errors.js';
import type { HubConnectionManager } from '../../hub/hub-client.js';
import {
  CAPTURE_FILES_MAX, allCaptureKeys, captureCounts, deleteCapture, enqueueCapture, forgetWatch, getCapture, listCaptures, listPending, lookupWatchEntries, markFile, markState, pageWatchEntries,
  purgeCompleted, recordAttemptFailure, recordWatchObservations, resetInterruptedFiles, retryFailed, watchCounts,
} from '../../store/repos/capture-queue.repo.js';
import type { CaptureFileInput, CaptureRow } from '../../store/repos/capture-queue.repo.js';
import { CAPTURE_TOTAL_MAX_BYTES, StagingError, removeStaged, removeStagingFolder, stageFile, sweepStaging, wipeStaging } from './capture-staging.js';

/**
 * The Agent's capture queue runner (32-SS3, Milestone 901, PD-184, PD-188, PD-199). It owns three jobs and nothing else:
 *
 * 1. **Acknowledge fast.** `submit` stages each file (a private copy, hashed and flushed, never referenced by its original path again), writes the queue row and the file rows in one
 *    transaction and answers `locally-saved` without any network call. For text and links that is a few milliseconds; the answer reports the measured time (the budget is 200 ms
 *    for text, and file copying is part of it by design: a capture is not acknowledged until its bytes are safe).
 * 2. **Drain when it can.** One single-flight loop uploads each staged file with the resumable upload client under the DEVICE credential (the session id is kept in the file row, so
 *    a restart or a dropped connection resumes), then posts the envelope with the SAME idempotency key on every attempt. Any 2xx is done, `duplicate: true` included. Failures
 *    back off with `captureBackoffMs` (5 s to 6 h, 20 attempts); a refusal repeating cannot change (`400`, `413`, ...) is `failed` at once and waits for the owner's Retry.
 * 3. **Hold, never lose.** When SaveSphere is not enrolled, the `savesphere` sync category is off, sync is paused, the Hub is offline or the Hub does not accept this device
 *    (401, or 403 `category-disabled`), nothing is attempted or counted: the capture stays where it is (`locally-saved` or `pending-upload`) and `status()` says why in one sentence.
 *
 * What it never does: write into the vault (a capture is an inbox item; there is no vault call in this file), touch the SaveSphere replica, keep a credential (the device token
 * lives in `HubConnectionManager`), log content, paths or tokens, or refer to an original path after staging.
 *
 * There is one runner per Agent (the Agent itself is single-instance through the pipe lock), and a drain is single-flight inside it.
 */

export const CAPTURE_POLL_MS = 60_000;
export const CAPTURE_PURGE_MS = 6 * 60 * 60 * 1000;

export class CaptureRuntimeError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'CaptureRuntimeError'; }
}

/** The part of the Hub the runner talks to (a fake in specs; `createManagerCapturePort` in the Agent). */
export interface CaptureHubPort {
  capture(envelope: SaveSphereCaptureEnvelope): Promise<SaveSphereCaptureResponse>;
  upload(source: UploadSource, options: { name: string; mime: string; sha256: string; uploadId: string | null; onSession: (uploadId: string) => void; signal: AbortSignal }): Promise<{ uploadId: string }>;
}

/** Every call goes through `deviceCall` with the device token and `authRetryOn403: false`: on these routes a 403 is the Hub's SaveSphere consent refusal, not an expired token. */
export function createManagerCapturePort(manager: Pick<HubConnectionManager, 'deviceCall'>): CaptureHubPort {
  const sha256Hex = async (bytes: Uint8Array): Promise<string> => createHash('sha256').update(bytes).digest('hex');
  return {
    capture: (envelope) => manager.deviceCall((api, token) => api.saveSphereCapture(token, envelope), { authRetryOn403: false }),
    upload: (source, o) => manager.deviceCall(
      (api, token) => uploadFileResumable(api, source, {
        auth: token, name: o.name, mime: o.mime, sha256: o.sha256, ...(o.uploadId === null ? {} : { uploadId: o.uploadId }), onSession: (s) => o.onSession(s.uploadId), signal: o.signal, sha256Hex,
      }),
      { authRetryOn403: false },
    ),
  };
}

export type CaptureManagerPort = Pick<HubConnectionManager, 'status' | 'onChange' | 'deviceCall'>;
export interface CaptureSyncPort {
  status(): Pick<AgentSyncStatus, 'phase' | 'categories'>;
  onStatus(listener: (status: AgentSyncStatus) => void): () => void;
}

export interface CaptureRuntimeDeps {
  db: Db;
  /** The device state directory: staged files live in `<dir>/capture-staging`. */
  dir: string;
  manager: CaptureManagerPort;
  sync: CaptureSyncPort;
  /** The idempotency key of a new capture (a UUIDv7). */
  newKey: () => string;
  /** This device's id, put in the envelope's source so the Hub can say where a capture came from. */
  deviceId?: () => string | null;
  /** The Work device mode (PD-193): when it answers true every new capture carries the source account `work`. Read at capture time, so a change applies to the next capture. */
  workDevice?: () => boolean;
  now?: () => Date;
  random?: () => number;
  /** Test seam: a Hub port other than the one built from the manager. */
  port?: CaptureHubPort;
  intervals?: Partial<{ pollMs: number; purgeMs: number }>;
}

export interface CaptureRuntime {
  /** Recovers interrupted uploads, sweeps orphans, purges old completions and starts draining. Safe to call once. */
  start(): void;
  stop(): void;
  /** Settles when the startup recovery has finished (specs). */
  readonly ready: Promise<void>;
  status(): CaptureStatus;
  onChange(listener: (status: CaptureStatus) => void): () => void;
  call<M extends CaptureAgentMethod>(method: M, params: unknown): Promise<CaptureAgentMethodMap[M]['result']>;
  submit(draft: CaptureDraftParams): Promise<CaptureSubmitResult>;
  list(params: CaptureAgentMethodMap['capture.list']['params']): CaptureQueueEntry[];
  retry(key: string): { retried: boolean };
  discard(key: string, confirmed: boolean): Promise<{ discarded: boolean }>;
  /** Watched-folder capture and its journal (Milestone 910, PD-194): main-only methods, parsed with the shared `WATCH_CAPTURE_METHODS` grammar. */
  callWatch<M extends WatchCaptureAgentMethod>(method: M, params: unknown): Promise<WatchCaptureAgentMethodMap[M]['result']>;
  /** Runs one drain pass now and resolves when it ends (specs and the explicit "send now"). */
  drainNow(): Promise<void>;
  /** Clear data and Reset this device removed the queue rows: remove what was staged too. */
  afterReset(): Promise<void>;
}

type Outcome = 'continue' | 'blocked';
type Classified =
  | { kind: 'blocked'; reason: CaptureBlockReason; latch: boolean }
  | { kind: 'permanent'; code: string }
  | { kind: 'retry'; code: string; dropUpload?: boolean }
  | { kind: 'aborted' };

const isAbort = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError';
const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** Maps whatever the Hub layer threw to what the queue does about it. `step` says whether an upload or the capture post failed (a 404 means different things). */
export function classifyCaptureError(error: unknown, step: 'upload' | 'post', resumedUpload: boolean): Classified {
  if (isAbort(error)) return { kind: 'aborted' };
  if (error instanceof StagingError) return { kind: 'permanent', code: error.code };
  if (error instanceof UploadAbandonedError) return { kind: 'retry', code: 'upload-lost', dropUpload: true };
  if (error instanceof HubManagerError) {
    switch (error.code) {
      case 'enrollment-revoked': return { kind: 'blocked', reason: 'device-refused', latch: false };
      case 'not-enrolled': return { kind: 'blocked', reason: 'not-enrolled', latch: false };
      case 'authority-changed': case 'untrusted-tls': case 'tls-untrusted': case 'incompatible': return { kind: 'blocked', reason: 'hub-unavailable', latch: false };
      default: return { kind: 'blocked', reason: 'offline', latch: false };
    }
  }
  if (isHubTransferredError(error)) return { kind: 'blocked', reason: 'hub-unavailable', latch: false };
  if (error instanceof HubApiError) {
    const { status } = error;
    if (status === 401) return { kind: 'blocked', reason: 'device-refused', latch: true };
    if (status === 403) {
      const consent = error.code === 'category-disabled' || error.reason === 'category-disabled' || /category/i.test(error.code);
      return { kind: 'blocked', reason: consent ? 'category-off' : 'device-refused', latch: true };
    }
    if (status === 404 || status === 410) {
      // A resumed upload session the Hub no longer has: start a new one. Anything else 404 is a Hub without these routes.
      if (step === 'upload' && resumedUpload) return { kind: 'retry', code: 'upload-lost', dropUpload: true };
      return { kind: 'blocked', reason: 'hub-unavailable', latch: true };
    }
    if (status === 405) return { kind: 'blocked', reason: 'hub-unavailable', latch: true };
    if (status === 413) return { kind: 'permanent', code: 'too-large' };
    if (status === 409) return { kind: 'retry', code: 'conflict', dropUpload: step === 'upload' };
    if (status === 408 || status === 425 || status === 429) return { kind: 'retry', code: 'rate-limited' };
    if (status === 507) return { kind: 'retry', code: 'hub-full' };
    if (status >= 500) return { kind: 'retry', code: 'server-error' };
    return { kind: 'permanent', code: 'refused' };
  }
  if (error instanceof HubProtocolError) return { kind: 'retry', code: 'hub-protocol' };
  return { kind: 'retry', code: 'network' };
}

interface FileSource extends UploadSource { close(): Promise<void> }
function fileSource(filePath: string, size: number): FileSource {
  let handle: FileHandle | null = null;
  return {
    size,
    async read(offset, length) {
      handle ??= await open(filePath, 'r');
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw new Error('The staged file is shorter than recorded.');
      return buffer;
    },
    async close() { const h = handle; handle = null; await h?.close().catch(() => undefined); },
  };
}

const preview = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > CAPTURE_PREVIEW_CHARS ? `${flat.slice(0, CAPTURE_PREVIEW_CHARS - 1)}…` : flat;
};

export function createCaptureRuntime(deps: CaptureRuntimeDeps): CaptureRuntime {
  const { db, dir, manager, sync } = deps;
  const now = deps.now ?? ((): Date => new Date());
  const random = deps.random ?? Math.random;
  const nowMs = (): number => now().getTime();
  const port = deps.port ?? createManagerCapturePort(manager);
  const intervals = { pollMs: CAPTURE_POLL_MS, purgeMs: CAPTURE_PURGE_MS, ...deps.intervals };

  let started = false;
  let running: Promise<void> | null = null;
  let rerun = false;
  let timer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let purgeTimer: NodeJS.Timeout | null = null;
  let unsubscribers: Array<() => void> = [];
  /** A Hub refusal (401, 403) the runner holds until something external changes; it is never counted as an attempt. */
  let refusal: CaptureBlockReason | null = null;
  let lastEmitted = '';
  let ready: Promise<void> = Promise.resolve();
  const inFlight = new Set<string>();
  const listeners = new Set<(status: CaptureStatus) => void>();
  let active: { key: string; controller: AbortController } | null = null;

  // --- Status -------------------------------------------------------------------------------------------------------------

  /** Why nothing can be sent right now (live from the Hub connection and sync state), or null. */
  function gateReason(): CaptureBlockReason | null {
    const hub = manager.status();
    switch (hub.state) {
      case 'standalone': return 'not-enrolled';
      case 'revoked': return 'device-refused';
      case 'incompatible': case 'untrusted-tls': case 'authority-changed': return 'hub-unavailable';
      case 'online': break;
      default: return 'offline';
    }
    const s = sync.status();
    if (s.phase === 'revoked') return 'device-refused';
    if (s.phase === 'hub-outdated' || s.phase === 'needs-reconcile') return 'hub-unavailable';
    if (s.phase === 'paused') return 'paused';
    if (s.categories.savesphere !== true) return 'category-off';
    return refusal;
  }

  function status(): CaptureStatus {
    const counts = captureCounts(db);
    const blockedBy = gateReason();
    return {
      blockedBy, message: blockedBy === null ? null : CAPTURE_BLOCK_MESSAGES[blockedBy],
      counts: { locallySaved: counts['locally-saved'], pendingUpload: counts['pending-upload'], savedToHub: counts['saved-to-hub'], failed: counts.failed },
      nextAttemptAt: isoOrNull(counts.nextAttemptAt), draining: running !== null,
    };
  }

  function emit(): void {
    let next: CaptureStatus;
    try { next = status(); } catch { return; /* the store closed under a late event */ }
    const key = JSON.stringify(next);
    if (key === lastEmitted) return;
    lastEmitted = key;
    for (const listener of [...listeners]) { try { listener(next); } catch { /* a listener must not break the queue */ } }
  }

  // --- The drain loop -------------------------------------------------------------------------------------------------------

  function schedule(delayMs: number): void {
    if (!started) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void run(); }, Math.max(0, delayMs));
    timer.unref();
  }

  /** An external change (the Hub came back, sync state moved, the poll fired, a capture arrived or was retried): forget a held refusal and look at the queue. */
  function wake(clearRefusal = true): void {
    if (clearRefusal) refusal = null;
    emit();
    schedule(0);
  }

  function run(): Promise<void> {
    if (running !== null) { rerun = true; return running; }
    running = (async () => {
      try {
        do { rerun = false; await drainPass(); } while (rerun && started);
      } catch {
        // A drain pass must never become an unhandled rejection (the store may have closed under it); the next trigger looks at the queue again.
      } finally {
        running = null;
        emit();
      }
    })();
    return running;
  }

  async function drainPass(): Promise<void> {
    if (!started) return;
    if (gateReason() !== null) return;
    for (let guard = 0; started && guard < 10_000; guard += 1) {
      const row = listPending(db, nowMs(), 1)[0];
      if (row === undefined) break;
      const outcome = await processOne(row);
      if (outcome === 'blocked') return;
    }
    const next = captureCounts(db).nextAttemptAt;
    if (next !== null) schedule(Math.max(1_000, next - nowMs()));
  }

  function resetUploading(key: string): void {
    const row = getCapture(db, key);
    if (row === null) return;
    for (const f of row.files) if (f.state === 'uploading') markFile(db, key, f.ordinal, { state: 'staged' });
  }

  async function processOne(row: CaptureRow): Promise<Outcome> {
    const key = row.idempotencyKey;
    const controller = new AbortController();
    active = { key, controller };
    let step: 'upload' | 'post' = 'upload';
    let resumed = false;
    let currentOrdinal = -1;
    try {
      if (row.state === 'locally-saved') markState(db, key, 'pending-upload', { now: nowMs(), nextAttemptAt: null });
      for (const file of row.files) {
        if (file.state === 'uploaded' && file.uploadId !== null) continue;
        currentOrdinal = file.ordinal;
        // The staged copy must still be what was captured; if it is gone nothing can recover the bytes, so the capture fails for the owner to see.
        let size = -1;
        try { size = existsSync(file.path) ? statSync(file.path).size : -1; } catch { size = -1; }
        if (size !== file.size) throw new StagingError('file-unreadable', 'staged-file-missing');
        markFile(db, key, file.ordinal, { state: 'uploading' });
        resumed = file.uploadId !== null;
        const source = fileSource(file.path, file.size);
        try {
          const uploaded = await port.upload(source, {
            name: file.name, mime: file.mime, sha256: file.sha256 ?? '', uploadId: getCapture(db, key)?.files.find((f) => f.ordinal === file.ordinal)?.uploadId ?? null,
            onSession: (uploadId) => { markFile(db, key, file.ordinal, { uploadId }); }, signal: controller.signal,
          });
          markFile(db, key, file.ordinal, { state: 'uploaded', uploadId: uploaded.uploadId });
        } finally {
          await source.close();
        }
      }
      currentOrdinal = -1;
      const fresh = getCapture(db, key);
      if (fresh === null) return 'continue';
      step = 'post';
      const uploadIds = fresh.files.map((f) => f.uploadId).filter((id): id is string => id !== null);
      const envelope = { ...(fresh.envelope as SaveSphereCaptureEnvelope), ...(uploadIds.length > 0 ? { files: uploadIds } : {}) };
      const receipt = await port.capture(envelope);
      // Any 2xx is done: a first answer (201) and a replay of the same key (200, `duplicate: true`) both mean the Hub has it.
      markState(db, key, 'saved-to-hub', { now: nowMs(), itemId: receipt.itemId });
      refusal = null;
      await removeStaged(dir, fresh.files.map((f) => f.path));
      return 'continue';
    } catch (error) {
      return handleFailure(key, error, step, resumed, currentOrdinal);
    } finally {
      if (active?.key === key) active = null;
      emit();
    }
  }

  function handleFailure(key: string, error: unknown, step: 'upload' | 'post', resumed: boolean, ordinal: number): Outcome {
    const verdict = classifyCaptureError(error, step, resumed);
    const stillQueued = getCapture(db, key) !== null;
    if (verdict.kind === 'aborted' || !stillQueued) return 'continue';
    if (verdict.kind === 'blocked') {
      if (verdict.latch) refusal = verdict.reason;
      resetUploading(key);
      return 'blocked';
    }
    if (verdict.kind === 'permanent') {
      if (ordinal >= 0) markFile(db, key, ordinal, { state: 'failed' });
      recordAttemptFailure(db, key, { now: nowMs(), errorCode: error instanceof StagingError && error.message === 'staged-file-missing' ? 'staged-file-missing' : verdict.code, retryable: false });
      return 'continue';
    }
    resetUploading(key);
    if (verdict.dropUpload && ordinal >= 0) markFile(db, key, ordinal, { uploadId: null, state: 'staged' });
    recordAttemptFailure(db, key, { now: nowMs(), errorCode: verdict.code, retryable: true, jitter: random() });
    return 'continue';
  }

  // --- Housekeeping ---------------------------------------------------------------------------------------------------------

  async function purge(): Promise<void> {
    try {
      const purged = purgeCompleted(db, nowMs());
      if (purged.stagedPaths.length > 0) await removeStaged(dir, purged.stagedPaths);
    } catch { /* retried at the next interval */ }
  }

  async function recover(): Promise<void> {
    try { resetInterruptedFiles(db); } catch { /* the next start tries again */ }
    await purge();
    try { await sweepStaging(dir, new Set(allCaptureKeys(db)), inFlight); } catch { /* the next start tries again */ }
  }

  // --- The queue API --------------------------------------------------------------------------------------------------------

  async function submit(draft: CaptureDraftParams): Promise<CaptureSubmitResult> {
    const began = performance.now();
    const paths = draft.paths ?? [];
    const text = draft.text ?? '';
    if (text.trim() === '' && draft.url === undefined && paths.length === 0) throw new CaptureRuntimeError('empty', 'There is nothing to capture.');
    if (Buffer.byteLength(text, 'utf8') > 256 * 1024) throw new CaptureRuntimeError('too-large', 'The text is over 256 KiB.');
    if (paths.length > CAPTURE_FILES_MAX) throw new CaptureRuntimeError('too-large', 'Too many files in one capture.');
    const key = deps.newKey();
    inFlight.add(key);
    try {
      const staged: CaptureFileInput[] = [];
      let budget = CAPTURE_TOTAL_MAX_BYTES;
      try {
        for (const [ordinal, source] of paths.entries()) {
          const file = await stageFile(dir, key, ordinal, source, budget);
          budget -= file.size;
          staged.push({ path: file.path, name: file.name, mime: file.mime, size: file.size, sha256: file.sha256 });
        }
      } catch (error) {
        await removeStagingFolder(dir, key);
        if (error instanceof StagingError) throw new CaptureRuntimeError(error.code, error.message);
        throw new CaptureRuntimeError('file-unreadable', 'A file could not be copied.');
      }
      const device = deps.deviceId?.() ?? null;
      const source = withWorkDeviceSource(deps.workDevice?.() === true, device === null || device === '' ? undefined : { deviceId: device });
      const envelope: SaveSphereCaptureEnvelope = {
        idempotencyKey: key, channel: draft.channel, ...(source === undefined ? {} : { source }), clientAt: now().toISOString(),
        ...(draft.title === undefined ? {} : { title: draft.title }), ...(text.trim() === '' ? {} : { text }), ...(draft.url === undefined ? {} : { url: draft.url }),
        ...(draft.remark === undefined || draft.remark.trim() === '' ? {} : { remark: draft.remark }),
      };
      const result = enqueueCapture(db, { idempotencyKey: key, channel: draft.channel, envelope, files: staged, now: nowMs() });
      if (!result.ok) {
        await removeStagingFolder(dir, key);
        throw new CaptureRuntimeError(result.error === 'queue-full' ? 'queue-full' : result.error === 'too-large' ? 'too-large' : 'invalid',
          result.error === 'queue-full' ? 'The capture queue is full. Wait for it to upload or discard some captures.' : 'The capture could not be saved.');
      }
      const ackMs = Math.round(performance.now() - began);
      wake(true);
      const blockedBy = gateReason();
      return { key, state: 'locally-saved', ackMs, fileCount: staged.length, blockedBy, message: blockedBy === null ? null : CAPTURE_BLOCK_MESSAGES[blockedBy] };
    } finally {
      inFlight.delete(key);
    }
  }

  function list(params: CaptureAgentMethodMap['capture.list']['params']): CaptureQueueEntry[] {
    return listCaptures(db, { states: params.states as CaptureQueueState[] | undefined, limit: params.limit }).map((row) => {
      const envelope = row.envelope as Partial<SaveSphereCaptureEnvelope>;
      return {
        key: row.idempotencyKey, channel: row.channel, state: row.state, attempts: row.attempts, nextAttemptAt: isoOrNull(row.nextAttemptAt), errorCode: row.errorCode, itemId: row.itemId,
        createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString(), completedAt: isoOrNull(row.completedAt),
        title: envelope.title ?? null, textPreview: typeof envelope.text === 'string' && envelope.text.trim() !== '' ? preview(envelope.text) : null, url: envelope.url ?? null,
        hasRemark: typeof envelope.remark === 'string' && envelope.remark !== '',
        files: row.files.map((f) => ({ name: f.name, size: f.size, mime: f.mime, state: f.state })),
      };
    });
  }

  function retry(key: string): { retried: boolean } {
    const result = retryFailed(db, key, nowMs());
    if (!result.ok) {
      if (result.error === 'unknown') throw new CaptureRuntimeError('not-found', 'That capture is not in the queue.');
      return { retried: false };
    }
    wake(true);
    return { retried: true };
  }

  async function discard(key: string, confirmed: boolean): Promise<{ discarded: boolean }> {
    if (confirmed !== true) throw new CaptureRuntimeError('confirmation-required', 'Discarding a capture needs the owner’s confirmation.');
    if (active?.key === key) active.controller.abort();
    const paths = deleteCapture(db, key);
    if (paths === null) return { discarded: false };
    await removeStaged(dir, paths);
    await removeStagingFolder(dir, key);
    emit();
    return { discarded: true };
  }

  // --- Watched-folder capture (Milestone 910, PD-184, PD-185, PD-194) ------------------------------------------------------------

  const sha256Hex = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

  function watchDevice(): string {
    const device = deps.deviceId?.() ?? null;
    if (device === null || device === '') throw new CaptureRuntimeError('no-device', 'This device has no identity yet.');
    return device;
  }

  /**
   * One watched file becomes one capture on the SAME queue as every other channel. Desktop main read the file and hashed it (`contentHash`); a file is staged here (a private copy,
   * hashed as it is copied) and refused `changed-while-reading` when the copy does not hash the same, so a half-written file is never captured. The version key is the same for
   * every edit of the path (the Hub keeps ONE item and adds versions), the idempotency key is per transition (previous hash to new hash), so a retry of a transition is a no-op and
   * A then B then A again is three captures. The source path appears in no row: the queue keeps the staged copy, the Hub gets the folder-relative path as `source.sourceId`.
   */
  async function submitWatch(p: WatchCaptureParams): Promise<WatchCaptureResult> {
    const device = watchDevice();
    const normalized = normalizeWatchPath(p.absPath);
    const versionKey = sha256Hex(`watch-version:v1\n${device}\n${normalized}`);
    const key = sha256Hex(`watch-folder:${device}:${normalized}:${p.previousHash ?? ''}>${p.contentHash}`);
    const already = getCapture(db, key);
    if (already !== null) {
      const env = already.envelope as { text?: string };
      return { key, created: false, sha256: p.contentHash, size: already.files[0]?.size ?? Buffer.byteLength(env.text ?? '', 'utf8'), blockedBy: gateReason() };
    }
    inFlight.add(key);
    try {
      const staged: CaptureFileInput[] = [];
      let size = 0;
      if (p.kind === 'file') {
        try {
          const file = await stageFile(dir, key, 0, p.absPath, p.maxFileBytes, p.maxFileBytes);
          staged.push({ path: file.path, name: file.name, mime: file.mime, size: file.size, sha256: file.sha256 });
          size = file.size;
          if (file.sha256 !== p.contentHash) throw new StagingError('file-unreadable', 'changed-while-reading');
        } catch (error) {
          await removeStagingFolder(dir, key);
          if (error instanceof StagingError) throw new CaptureRuntimeError(error.message === 'changed-while-reading' ? 'changed-while-reading' : error.code, error.message);
          throw new CaptureRuntimeError('file-unreadable', 'The file could not be copied.');
        }
      } else {
        size = Buffer.byteLength(p.text ?? '', 'utf8');
        if (size > 256 * 1024) throw new CaptureRuntimeError('too-large', 'The note is over 256 KiB.');
      }
      const source = withWorkDeviceSource(deps.workDevice?.() === true, { deviceId: device, sourceId: p.relPath.slice(0, 512) });
      const envelope: SaveSphereCaptureEnvelope = {
        idempotencyKey: key, channel: 'watch-folder', ...(source === undefined ? {} : { source }), clientAt: now().toISOString(), versionKey,
        ...(p.title === undefined || p.title === '' ? {} : { title: p.title }), ...(p.kind === 'note' ? { text: p.text as string } : {}),
      };
      const result = enqueueCapture(db, { idempotencyKey: key, channel: 'watch-folder', envelope, files: staged, now: nowMs() });
      if (!result.ok) {
        await removeStagingFolder(dir, key);
        throw new CaptureRuntimeError(result.error === 'queue-full' ? 'queue-full' : result.error === 'too-large' ? 'too-large' : 'invalid', result.error === 'queue-full' ? 'The capture queue is full.' : 'The capture could not be saved.');
      }
      wake(true);
      return { key, created: result.created, sha256: p.contentHash, size, blockedBy: gateReason() };
    } finally {
      inFlight.delete(key);
    }
  }

  const toRecord = (e: ReturnType<typeof lookupWatchEntries>[number]): WatchJournalRecord => ({
    path: e.path, size: e.size, mtimeMs: e.mtimeMs, contentHash: e.contentHash, outcome: e.outcome, reason: e.reason, capturedKey: e.capturedKey,
  });

  async function callWatch(method: WatchCaptureAgentMethod, params: unknown): Promise<unknown> {
    const definition = WATCH_CAPTURE_METHODS[method];
    if (definition === undefined) throw new CaptureRuntimeError('unknown-method', 'Unknown method.');
    const parsed = (definition.parse as (value: unknown) => { ok: true; params: unknown } | { ok: false; message: string })(params);
    if (!parsed.ok) throw new CaptureRuntimeError('invalid-params', parsed.message);
    switch (method) {
      case 'watch.capture': return submitWatch(parsed.params as WatchCaptureParams);
      case 'watch.journal.lookup': {
        const p = parsed.params as WatchCaptureAgentMethodMap['watch.journal.lookup']['params'];
        return lookupWatchEntries(db, watchDevice(), p.folderId, p.paths).map(toRecord);
      }
      case 'watch.journal.page': {
        const p = parsed.params as WatchCaptureAgentMethodMap['watch.journal.page']['params'];
        const page = pageWatchEntries(db, watchDevice(), p.folderId, p.after, p.limit);
        return { entries: page.entries.map(toRecord), next: page.next };
      }
      case 'watch.journal.record': {
        const p = parsed.params as WatchCaptureAgentMethodMap['watch.journal.record']['params'];
        const device = watchDevice();
        const seenAt = nowMs();
        return { recorded: recordWatchObservations(db, p.entries.map((e) => ({ deviceId: device, folderId: p.folderId, ...e, seenAt }))) };
      }
      case 'watch.journal.forget': {
        const p = parsed.params as WatchCaptureAgentMethodMap['watch.journal.forget']['params'];
        return { removed: forgetWatch(db, watchDevice(), p.folderId, p.path) };
      }
      case 'watch.journal.counts': {
        const p = parsed.params as WatchCaptureAgentMethodMap['watch.journal.counts']['params'];
        return { ...watchCounts(db, watchDevice(), p.folderId), workDevice: deps.workDevice?.() === true };
      }
      default: throw new CaptureRuntimeError('unknown-method', 'Unknown method.');
    }
  }

  /** The connection and sync notify on every contact and run; only a change that can matter (the Hub state, the sync phase, the SaveSphere category) lifts a held refusal. */
  let lastSignature = '';
  const signature = (): string => `${manager.status().state}|${sync.status().phase}|${sync.status().categories.savesphere === true}`;
  function wakeOnChange(): void {
    if (!started) return;
    const next = signature();
    if (next === lastSignature) { emit(); return; }
    lastSignature = next;
    wake(true);
  }
  function wakeOnPoll(): void { if (started) wake(true); }

  return {
    start() {
      if (started) return;
      started = true;
      lastSignature = signature();
      unsubscribers = [manager.onChange(wakeOnChange), sync.onStatus(wakeOnChange)];
      pollTimer = setInterval(wakeOnPoll, intervals.pollMs);
      pollTimer.unref();
      purgeTimer = setInterval(() => { void purge(); }, intervals.purgeMs);
      purgeTimer.unref();
      ready = recover().then(() => { if (started) wake(true); });
      emit();
    },
    stop() {
      started = false;
      for (const t of [timer, pollTimer, purgeTimer]) if (t !== null) clearTimeout(t);
      timer = pollTimer = purgeTimer = null;
      for (const off of unsubscribers) off();
      unsubscribers = [];
      active?.controller.abort();
    },
    get ready() { return ready; },
    status,
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async call(method, params) {
      const definition = CAPTURE_METHODS[method];
      if (definition === undefined) throw new CaptureRuntimeError('unknown-method', 'Unknown method.');
      const parsed = (definition.parse as (value: unknown) => { ok: true; params: unknown } | { ok: false; message: string })(params);
      if (!parsed.ok) throw new CaptureRuntimeError('invalid-params', parsed.message);
      const p = parsed.params;
      switch (method) {
        case 'capture.submit': return submit(p as CaptureDraftParams) as never;
        case 'capture.list': return list(p as CaptureAgentMethodMap['capture.list']['params']) as never;
        case 'capture.retry': return retry((p as { key: string }).key) as never;
        case 'capture.discard': return discard((p as { key: string }).key, (p as { confirmed: boolean }).confirmed) as never;
        case 'capture.status': return status() as never;
        default: throw new CaptureRuntimeError('unknown-method', 'Unknown method.');
      }
    },
    callWatch: callWatch as CaptureRuntime['callWatch'],
    submit,
    list,
    retry,
    discard,
    async drainNow() { refusal = null; await run(); },
    async afterReset() {
      active?.controller.abort();
      await wipeStaging(dir);
      refusal = null;
      emit();
    },
  };
}
