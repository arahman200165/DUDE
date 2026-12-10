import { isCaptureQueueDue, nextCaptureQueueWake, reduceCaptureQueue, type CaptureQueueEvent, type CaptureQueueFailure } from '@dude-devtools/savesphere/capture-queue';
import { toCaptureEnvelope, type CaptureReceipt } from './savesphere-capture';
import { mapSaveSphereError } from './savesphere-errors';
import type { CaptureMeta, CapturePayload, QueuedFileMeta } from './savesphere-capture-queue-store';
import { statusOf } from './savesphere-capture-queue-store';
import type { SaveSpherePort } from './savesphere.port';

/** What the runner needs of the store (the real `CaptureQueueStore` satisfies it; specs pass a fake). */
export interface CaptureQueueRunnerStore {
  listMeta(): Promise<CaptureMeta[]>;
  readPayload(key: string): Promise<CapturePayload | null>;
  savePayload(key: string, payload: CapturePayload): Promise<void>;
  setStatus(key: string, status: ReturnType<typeof statusOf>): Promise<CaptureMeta | null>;
  readFile(key: string, index: number, meta: QueuedFileMeta): Promise<File | null>;
  remove(key: string): Promise<void>;
}

export const RUNNER_BUSY = Symbol('capture-queue-runner-busy');

export interface CaptureQueueRunnerDeps {
  readonly store: CaptureQueueRunnerStore;
  readonly port: Pick<SaveSpherePort, 'uploadFile' | 'capture'>;
  readonly now: () => number;
  readonly online: () => boolean;
  /** 0..1, for the backoff jitter. */
  readonly random: () => number;
  /**
   * Runs `fn` as the single runner across every tab of this browser (`navigator.locks`, one at a time); resolves `RUNNER_BUSY` instead when another tab already holds it. Default: runs `fn`
   * (the in-process guard in `drain` still keeps one pass at a time).
   */
  readonly exclusive?: <T>(fn: () => Promise<T>) => Promise<T | typeof RUNNER_BUSY>;
  /** An entry changed state or left the queue: the view reads it again. */
  readonly onChange?: () => void;
  /** An entry reached the Hub (any 2xx, the first receipt or a replay). */
  readonly onSaved?: (key: string, receipt: CaptureReceipt) => void;
}

export interface DrainOptions {
  /** "Upload now": ignore the backoff of waiting entries (a failed entry still waits for Retry). */
  readonly force?: boolean;
}

export interface DrainResult {
  readonly sent: number;
  /** Entries that became `failed` in this pass. */
  readonly failed: number;
  /** Entries that failed in a way that may pass and wait for their next attempt. */
  readonly retrying: number;
  /** A 401 (or no Hub adapter) stopped the pass: nothing was counted against the entries. */
  readonly paused: boolean;
  readonly offline: boolean;
  /** Another tab holds the runner lock. */
  readonly busy: boolean;
  /** When the next waiting entry may be tried, or null. */
  readonly nextWakeAt: number | null;
}

type Outcome =
  | { readonly kind: 'sent' }
  | { readonly kind: 'retry'; readonly stop: boolean }
  | { readonly kind: 'failed' }
  | { readonly kind: 'paused' };

/**
 * Drains the capture queue (32-SS3, Milestone 900; PD-184, PD-187): oldest first, one entry at a time, files through the resumable upload (an upload that completed or is open is reused, and its progress is
 * kept in the sealed payload so it survives a reload), then the envelope with the SAME idempotency key on every attempt. The entry leaves the queue on ANY 2xx (the first receipt or a replay of it).
 * A 401 pauses the pass and keeps the queue (nothing is counted); a network failure, 5xx or 429 backs off (`reduceCaptureQueue`) and stops the pass (the cause is shared); a 4xx refusal or a
 * 413 makes that entry `failed` (Retry or Discard) and the pass goes on. It owns no timer, no listener and no signal: the service decides when to call `drain`.
 */
export class CaptureQueueRunner {
  private running: Promise<DrainResult> | null = null;
  private rerun = false;
  private rerunForce = false;

  constructor(private readonly deps: CaptureQueueRunnerDeps) {}

  /** Runs a pass. A call during a pass joins it: it is followed by one more pass, so a capture added meanwhile is not missed. */
  drain(options: DrainOptions = {}): Promise<DrainResult> {
    if (this.running !== null) {
      this.rerun = true;
      this.rerunForce ||= options.force === true;
      return this.running;
    }
    const run = this.run(options).finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private async run(options: DrainOptions): Promise<DrainResult> {
    let force = options.force === true;
    const total = { sent: 0, failed: 0, retrying: 0 };
    let last: DrainResult | null = null;
    do {
      this.rerun = false;
      const locked = await (this.deps.exclusive ?? ((fn) => fn()))(() => this.pass(force));
      if (locked === RUNNER_BUSY) return { ...total, paused: false, offline: false, busy: true, nextWakeAt: null };
      last = locked;
      total.sent += locked.sent;
      total.failed += locked.failed;
      total.retrying += locked.retrying;
      force = this.rerunForce;
      this.rerunForce = false;
      if (locked.paused || locked.offline) this.rerun = false;
    } while (this.rerun);
    return { ...(last as DrainResult), ...total };
  }

  private async pass(force: boolean): Promise<DrainResult> {
    const { store } = this.deps;
    const result = { sent: 0, failed: 0, retrying: 0, paused: false, offline: false, busy: false };
    if (!this.deps.online()) return { ...result, offline: true, nextWakeAt: nextCaptureQueueWake((await store.listMeta()).map(statusOf)) };
    const due = (await store.listMeta()).filter((meta) => isCaptureQueueDue(statusOf(meta), this.deps.now(), force));
    for (const meta of due) {
      if (!this.deps.online()) {
        result.offline = true;
        break;
      }
      const outcome = await this.send(meta);
      if (outcome.kind === 'sent') result.sent += 1;
      else if (outcome.kind === 'failed') result.failed += 1;
      else if (outcome.kind === 'retry') {
        result.retrying += 1;
        if (outcome.stop) break;
      } else {
        result.paused = true;
        break;
      }
    }
    return { ...result, nextWakeAt: nextCaptureQueueWake((await store.listMeta()).map(statusOf)) };
  }

  private async transition(meta: Pick<CaptureMeta, 'key' | 'state' | 'attempts' | 'nextAttemptAt' | 'failure'>, event: CaptureQueueEvent): Promise<void> {
    const next = reduceCaptureQueue(statusOf(meta), event);
    if (next !== null) await this.deps.store.setStatus(meta.key, next);
    this.deps.onChange?.();
  }

  private async send(meta: CaptureMeta): Promise<Outcome> {
    const { store, port } = this.deps;
    const refuse = async (failure: Exclude<CaptureQueueFailure, 'gave-up'>): Promise<Outcome> => {
      await this.transition(meta, { type: 'refused', failure });
      return { kind: 'failed' };
    };
    await this.transition(meta, { type: 'attempt-started' });
    const payload = await store.readPayload(meta.key);
    // A record that cannot be opened (damaged, or sealed by another key) can never be sent: it waits for Discard.
    if (payload === null) return refuse('refused');

    // Progress writes are chained, so the sealed payload always ends as the newest state.
    let writes: Promise<void> = Promise.resolve();
    const persist = (): void => {
      const snapshot: CapturePayload = JSON.parse(JSON.stringify(payload)) as CapturePayload;
      writes = writes.then(() => store.savePayload(meta.key, snapshot)).catch(() => undefined);
    };
    try {
      const uploadIds: string[] = [];
      for (const [index, fileMeta] of payload.files.entries()) {
        const progress = payload.uploads[index] ?? null;
        if (progress?.complete === true) {
          uploadIds.push(progress.uploadId);
          continue;
        }
        const file = await store.readFile(meta.key, index, fileMeta);
        if (file === null) {
          await writes;
          return await refuse('refused');
        }
        try {
          const uploaded = await port.uploadFile(file, {
            ...(progress === null ? {} : { uploadId: progress.uploadId }),
            onSession: (uploadId) => {
              payload.uploads[index] = { uploadId, complete: false };
              persist();
            },
          });
          payload.uploads[index] = { uploadId: uploaded.uploadId, complete: true };
          persist();
          uploadIds.push(uploaded.uploadId);
        } catch (error) {
          // A session the Hub has closed (or no longer knows) cannot be continued: the next attempt starts this file over.
          const mapped = mapSaveSphereError(error);
          if (mapped.reason === 'upload-abandoned' || mapped.kind === 'not-found') {
            payload.uploads[index] = null;
            persist();
          }
          throw error;
        }
      }
      let receipt: CaptureReceipt;
      try {
        receipt = await port.capture(toCaptureEnvelope(payload.draft, uploadIds));
      } catch (error) {
        // The Hub does not know a finished upload any more (a 404): send the files again next time.
        if (mapSaveSphereError(error).kind === 'not-found') {
          payload.uploads.fill(null);
          persist();
        }
        throw error;
      }
      await writes;
      await store.remove(meta.key);
      this.deps.onChange?.();
      this.deps.onSaved?.(meta.key, receipt);
      return { kind: 'sent' };
    } catch (error) {
      await writes;
      return this.classify(meta, error);
    }
  }

  private async classify(meta: CaptureMeta, error: unknown): Promise<Outcome> {
    const mapped = mapSaveSphereError(error);
    switch (mapped.kind) {
      case 'unauthorized':
      case 'unavailable':
        // Signed out (or no Hub adapter): nothing was sent, so nothing is counted against the entry. It keeps waiting.
        await this.transition(meta, { type: 'paused' });
        return { kind: 'paused' };
      case 'too-large':
        await this.transition(meta, { type: 'refused', failure: 'too-large' });
        return { kind: 'failed' };
      case 'rejected':
        // A full Hub disk and an upload session that was closed pass; every other refusal does not.
        if (mapped.reason !== 'storage-full' && mapped.reason !== 'upload-abandoned') {
          await this.transition(meta, { type: 'refused', failure: 'refused' });
          return { kind: 'failed' };
        }
        break;
      case 'conflict':
        await this.transition(meta, { type: 'refused', failure: 'refused' });
        return { kind: 'failed' };
      default:
        break;
    }
    // unreachable, transferred, incompatible, not-found, storage-full, upload-abandoned: back off and try again.
    await this.transition(meta, { type: 'attempt-failed', now: this.deps.now(), jitter: this.deps.random() });
    // A Hub that cannot be reached will not answer the next entry either: end the pass. Other causes belong to this entry alone.
    return { kind: 'retry', stop: mapped.kind === 'unreachable' || mapped.kind === 'transferred' || mapped.kind === 'incompatible' };
  }
}
