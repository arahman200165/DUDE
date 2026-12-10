import type { CaptureBlockReason, DrainOptions, DrainResult } from './runner';

/**
 * The JavaScript side of the Kotlin capture upload job (32-SS3, Milestone 903, PD-186), pure over a port so a node spec covers it: scheduling it, asking whether it is the uploader right now,
 * taking the queue for the foreground drain without ever sharing it, and turning what its last run left on disk into the app's own vocabulary. The job itself is `CaptureUploadWorker` in the
 * `dude-devtools-hub` module (a WorkManager `CoroutineWorker`; no JavaScript runs in it). Nothing here carries content, a path or a credential: the port moves a few booleans and closed words.
 */

/** What the last worker run did (`last-run.json`, written by Kotlin): only closed words and counts. */
export type CaptureUploadOutcome = 'idle' | 'uploaded' | 'waiting' | 'blocked' | 'stopped' | 'no-target' | 'error';
export interface CaptureUploadLastRun {
  readonly at: number;
  readonly outcome: CaptureUploadOutcome;
  /** The closed reason a `blocked` run stopped for (`BlockReason.code` in Kotlin), or null. */
  readonly block: string | null;
  readonly uploaded: number;
  readonly failed: number;
  readonly retrying: number;
}
export interface CaptureUploadStatus {
  /** WorkManager has the job waiting or running. */
  readonly scheduled: boolean;
  /** The job is uploading RIGHT NOW (it holds the queue). */
  readonly running: boolean;
  /** The foreground drain holds the queue. */
  readonly foreground: boolean;
  readonly lastRun: CaptureUploadLastRun | null;
}

/** The native calls (`src/hub/native.ts`), injected so this module imports no native code. */
export interface CaptureUploadJobPort {
  schedule(): Promise<void>;
  cancel(): Promise<void>;
  status(): Promise<unknown>;
  beginForeground(): Promise<boolean>;
  endForeground(): Promise<void>;
}

const OUTCOMES: readonly CaptureUploadOutcome[] = ['idle', 'uploaded', 'waiting', 'blocked', 'stopped', 'no-target', 'error'];
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

/** Strict: whatever the bridge answers that is not the closed shape is "no status" (never trusted, never shown). */
export function parseCaptureUploadStatus(raw: unknown): CaptureUploadStatus | null {
  if (!isRecord(raw) || typeof raw.scheduled !== 'boolean' || typeof raw.running !== 'boolean' || typeof raw.foreground !== 'boolean') return null;
  let lastRun: CaptureUploadLastRun | null = null;
  const last = raw.lastRun;
  if (isRecord(last) && (OUTCOMES as readonly unknown[]).includes(last.outcome) && typeof last.at === 'number') {
    lastRun = {
      at: last.at, outcome: last.outcome as CaptureUploadOutcome, block: typeof last.block === 'string' ? last.block.slice(0, 32) : null,
      uploaded: count(last.uploaded), failed: count(last.failed), retrying: count(last.retrying),
    };
  }
  return { scheduled: raw.scheduled, running: raw.running, foreground: raw.foreground, lastRun };
}

const BLOCKS: Readonly<Record<string, CaptureBlockReason>> = {
  'not-enrolled': 'not-enrolled', 'device-refused': 'device-refused', 'category-off': 'category-off', 'hub-unavailable': 'hub-unavailable',
};
/** The reason the last run stopped with the queue kept, in the words the capture screen already has, or null when it did not stop for one. */
export function blockOfLastRun(lastRun: CaptureUploadLastRun | null): CaptureBlockReason | null {
  if (lastRun === null || (lastRun.outcome !== 'blocked' && lastRun.outcome !== 'no-target')) return null;
  return lastRun.block === null ? null : (BLOCKS[lastRun.block] ?? null);
}
/** A `DrainResult` for a worker run that stopped for a reason (so the screen's banner needs no second path), or null. */
export function drainResultOfLastRun(lastRun: CaptureUploadLastRun | null): DrainResult | null {
  const blocked = blockOfLastRun(lastRun);
  return blocked === null ? null : { sent: 0, failed: 0, retrying: 0, blocked, nextWakeAt: null };
}

export interface CaptureUploadJob {
  /** False when there is no native job (a host without the module): the foreground drain is then the uploader. */
  readonly available: boolean;
  /** The last known answer to "is the worker uploading right now?" (the gate of the foreground drain); refreshed by [refresh] and by every schedule. */
  isWorkerRunning(): boolean;
  /** Reads the job's status (never throws; null when unavailable or unreadable). */
  refresh(): Promise<CaptureUploadStatus | null>;
  /** Starts the job (an immediate run, or a nudge to the running one). True when the job is now the uploader; false when it could not be scheduled (the caller falls back). */
  schedule(): Promise<boolean>;
  cancel(): Promise<void>;
  /** The foreground drain takes the queue. False while the worker holds it. With no job, always true. */
  beginForeground(): Promise<boolean>;
  endForeground(): Promise<void>;
}

export function createCaptureUploadJob(port: CaptureUploadJobPort | null): CaptureUploadJob {
  let running = false;
  const job: CaptureUploadJob = {
    available: port !== null,
    isWorkerRunning: () => running,
    async refresh() {
      if (port === null) return null;
      try {
        const status = parseCaptureUploadStatus(await port.status());
        if (status !== null) running = status.running;
        return status;
      } catch {
        return null;
      }
    },
    async schedule() {
      if (port === null) return false;
      try { await port.schedule(); } catch { return false; }
      return true;
    },
    async cancel() {
      if (port === null) return;
      try { await port.cancel(); } catch { /* nothing waits for a cancel */ }
      running = false;
    },
    async beginForeground() {
      if (port === null) return true;
      try {
        const granted = await port.beginForeground();
        if (!granted) running = true;
        return granted === true;
      } catch {
        // A bridge that cannot answer cannot be trusted to keep the worker away: do not upload beside it.
        return false;
      }
    },
    async endForeground() {
      if (port === null) return;
      try { await port.endForeground(); } catch { /* the lease expires by itself */ }
    },
  };
  return job;
}

export interface UploadRequesterDeps {
  readonly job: CaptureUploadJob;
  /** What this phone already knows blocks any upload (not connected, SaveSphere off), or null. */
  readonly gate: () => Promise<CaptureBlockReason | null>;
  /** The foreground drain (`startForegroundDrain`); it takes the queue itself. */
  readonly foreground: (options?: DrainOptions) => Promise<DrainResult | null>;
}

/**
 * The ONE way a capture upload is requested from the app (the capture screen's save, open and return to the foreground; the app-open reconcile). PD-186: the job is the uploader.
 * - an automatic request (a save, an open) schedules the job and returns what its last run said (a block reason as a `DrainResult`, or null); it never starts the foreground drain, because
 *   the job starts within a second and two uploaders on one directory race;
 * - "Upload now" and Retry (`force`) take the foreground drain, which refuses while the job is uploading (`beginForeground`), and ask the job to look again when the drain is done, so a
 *   capture that waits for its backoff is woken;
 * - a host without the job (no native module) or a job that could not be scheduled falls back to the foreground drain, as before Milestone 903.
 */
export function createUploadRequester(deps: UploadRequesterDeps): (options?: DrainOptions) => Promise<DrainResult | null> {
  const { job } = deps;
  return async (options) => {
    const blocked = await deps.gate();
    if (blocked !== null) return { sent: 0, failed: 0, retrying: 0, blocked, nextWakeAt: null };
    if (options?.force !== true && job.available) {
      if (await job.schedule()) return drainResultOfLastRun((await job.refresh())?.lastRun ?? null);
    }
    await job.refresh();
    const result = await deps.foreground(options);
    // The drain may have left a capture waiting for its backoff: the job is what wakes it.
    if (job.available) void job.schedule();
    return result;
  };
}
