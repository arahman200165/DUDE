import type {
  DesktopHubResult, DesktopMirrorInitialBatch, DesktopMirrorPushPayload, DesktopMirrorPushResult,
} from '@dude-devtools/contracts/shared/models/platform-bridge.model';

/**
 * The renderer's driver of the Markdown mirror (32-SS3, Milestone 919 part B; PD-195): plain TypeScript with no Angular, no Yjs and no bridge of its own. The main process writes the files; this decides
 * WHEN an item is handed over. `notifyChanged(itemId)` is the explicit entry point (the change feed calls it): notifications of one item are debounced and coalesced into one push, at most one push
 * per item is in flight (a change during a push schedules exactly one more after it), at most `concurrency` pushes run at once, and a transient failure is retried with a growing delay and given up
 * after `maxAttempts` tries (counted in `stats.gaveUp`). What a push carries comes from the injected `MirrorPayloadSource`; `null` means the item is not mirrorable and nothing is sent. Trashing and
 * restoring are just the next payload (`trashed`). Nothing is pushed unless the driver was started, and `stop()` cancels every timer and every wait.
 */
export interface MirrorBridgePort {
  pushItem(payload: DesktopMirrorPushPayload): Promise<DesktopHubResult<DesktopMirrorPushResult>>;
  initialSync(params: { readonly grantId: string; readonly completedThrough?: string; readonly limit?: number; readonly restart?: boolean }): Promise<DesktopHubResult<DesktopMirrorInitialBatch>>;
}

export interface MirrorPayloadSource {
  /** The item as the mirror takes it, or `null` when it is not mirrorable (gone, a file item, a vault item). May reject: the driver treats that as a transient failure. */
  build(itemId: string): Promise<DesktopMirrorPushPayload | null>;
}

export interface MirrorTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface MirrorDriverOptions {
  readonly bridge: MirrorBridgePort;
  readonly source: MirrorPayloadSource;
  /** Quiet time after the last notification of an item before it is pushed. Default 1500. */
  readonly debounceMs?: number;
  /** Pushes running at once. Default 2. */
  readonly concurrency?: number;
  /** Tries per item (the first push counts) before it is given up. Default 5. */
  readonly maxAttempts?: number;
  /** The wait before the retry that follows failure number `failures` (1-based). Default 1 s doubling to 30 s. */
  readonly backoffMs?: (failures: number) => number;
  /** Ids asked of the initial sync per batch. Default 50. */
  readonly batchLimit?: number;
  readonly timers?: MirrorTimers;
  /** What the initial sync awaits between batches so the page stays responsive. Default a zero-delay timer. */
  readonly yieldToEventLoop?: () => Promise<void>;
}

export interface MirrorDriverStats {
  /** Pushes the main process accepted (whatever the outcome it reported per grant). */
  pushed: number;
  /** Items that were not mirrorable. */
  skipped: number;
  /** Pushes refused for a reason a retry cannot fix. */
  failed: number;
  /** Items given up after the last allowed try. */
  gaveUp: number;
  /** Retries scheduled after a transient failure. */
  retries: number;
}

export type MirrorInitialSyncOutcome = 'done' | 'stopped' | 'stalled' | 'error';

/** The closed codes a retry can fix. */
const TRANSIENT_CODES: ReadonlySet<string> = new Set(['unavailable', 'agent-unavailable']);

type PushEnd = 'done' | 'skipped' | 'failed' | 'gave-up' | 'stopped';

interface Entry {
  timer: unknown;
  queued: boolean;
  inflight: boolean;
  /** A change arrived while the push was running: one more push follows it. */
  dirty: boolean;
  failures: number;
  waiters: Array<(end: PushEnd) => void>;
}

const DEFAULT_BACKOFF = (failures: number): number => Math.min(30_000, 1000 * 2 ** (failures - 1));

export class MirrorDriver {
  readonly stats: MirrorDriverStats = { pushed: 0, skipped: 0, failed: 0, gaveUp: 0, retries: 0 };

  private readonly bridge: MirrorBridgePort;
  private readonly source: MirrorPayloadSource;
  private readonly debounceMs: number;
  private readonly concurrency: number;
  private readonly maxAttempts: number;
  private readonly backoffMs: (failures: number) => number;
  private readonly batchLimit: number;
  private readonly timers: MirrorTimers;
  private readonly yieldNow: () => Promise<void>;

  private running = false;
  /** Bumped by `start` and `stop`: work from an earlier run never schedules anything. */
  private generation = 0;
  private readonly entries = new Map<string, Entry>();
  private readonly ready: string[] = [];
  private active = 0;
  private activeWaiters: Array<() => void> = [];
  private readonly syncing = new Map<string, { promise: Promise<MirrorInitialSyncOutcome>; again: boolean }>();

  constructor(options: MirrorDriverOptions) {
    this.bridge = options.bridge;
    this.source = options.source;
    this.debounceMs = options.debounceMs ?? 1500;
    this.concurrency = Math.max(1, options.concurrency ?? 2);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF;
    this.batchLimit = Math.max(1, options.batchLimit ?? 50);
    this.timers = options.timers ?? { setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
    const timers = this.timers;
    this.yieldNow = options.yieldToEventLoop ?? (() => new Promise<void>((resolve) => void timers.setTimeout(resolve, 0)));
  }

  get isRunning(): boolean { return this.running; }
  /** Items waiting for their debounce, a retry, a free slot or an answer. */
  get pending(): number { return this.entries.size; }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.generation += 1;
  }

  /** Cancels every timer, every queued push and every wait. A push already in flight finishes, but nothing follows it. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.generation += 1;
    for (const entry of this.entries.values()) {
      if (entry.timer !== null) this.timers.clearTimeout(entry.timer);
      entry.timer = null;
      this.settle(entry, 'stopped');
    }
    this.entries.clear();
    this.ready.length = 0;
    this.wakeDrain();
  }

  /** A note or bookmark changed. Ignored while the driver is not started. */
  notifyChanged(itemId: string): void {
    if (!this.running || itemId.length === 0) return;
    const entry = this.entry(itemId);
    if (entry.inflight) { entry.dirty = true; return; }
    this.schedule(itemId, entry, this.debounceMs);
  }

  /** Runs every pending timer now and resolves when nothing is waiting, queued or in flight. For specs and for a graceful stop. */
  async drain(): Promise<void> {
    for (;;) {
      for (const [itemId, entry] of [...this.entries]) {
        if (entry.timer !== null) { this.timers.clearTimeout(entry.timer); entry.timer = null; this.enqueue(itemId, entry); }
      }
      if (this.active > 0) { await new Promise<void>((resolve) => this.activeWaiters.push(resolve)); continue; }
      if (this.ready.length > 0) { this.pump(); continue; }
      if (![...this.entries.values()].some((entry) => entry.timer !== null || entry.queued || entry.inflight)) return;
    }
  }

  /**
   * The first pass of a grant: asks the main process for the next ids that need their first push, in bounded batches, pushes each (through the same limits as any push) and reports the last id of the
   * batch that is done as `completedThrough`, so a restart resumes from the journal's cursor. A batch with an item that was given up stops the pass (`stalled`) at the last fully done id: it
   * resumes on the next call. `restart` begins a new pass. A second call for the same grant while one runs joins it (a `restart` makes it run once more).
   */
  initialSync(grantId: string, options: { readonly restart?: boolean } = {}): Promise<MirrorInitialSyncOutcome> {
    if (!this.running) return Promise.resolve('stopped');
    const current = this.syncing.get(grantId);
    if (current !== undefined) {
      if (options.restart === true) current.again = true;
      return current.promise;
    }
    const slot = { promise: Promise.resolve<MirrorInitialSyncOutcome>('done'), again: false };
    slot.promise = this.runInitialSync(grantId, options.restart === true, slot).finally(() => {
      if (this.syncing.get(grantId) === slot) this.syncing.delete(grantId);
    });
    this.syncing.set(grantId, slot);
    return slot.promise;
  }

  /** The change feed lost track of what changed: begin a new initial pass for each grant. */
  async rescanAll(grantIds: readonly string[]): Promise<void> {
    for (const grantId of grantIds) await this.initialSync(grantId, { restart: true });
  }

  // ---- Internals --------------------------------------------------------------------------------------------------------------------------

  private entry(itemId: string): Entry {
    let entry = this.entries.get(itemId);
    if (entry === undefined) {
      entry = { timer: null, queued: false, inflight: false, dirty: false, failures: 0, waiters: [] };
      this.entries.set(itemId, entry);
    }
    return entry;
  }

  private schedule(itemId: string, entry: Entry, delayMs: number): void {
    if (entry.timer !== null) this.timers.clearTimeout(entry.timer);
    entry.timer = this.timers.setTimeout(() => { entry.timer = null; this.enqueue(itemId, entry); }, delayMs);
  }

  private enqueue(itemId: string, entry: Entry): void {
    if (!this.running || entry.queued || entry.inflight) return;
    entry.queued = true;
    this.ready.push(itemId);
    this.pump();
  }

  private pump(): void {
    while (this.running && this.active < this.concurrency && this.ready.length > 0) {
      const itemId = this.ready.shift() as string;
      const entry = this.entries.get(itemId);
      if (entry === undefined) continue;
      entry.queued = false;
      this.active += 1;
      entry.inflight = true;
      void this.run(itemId, entry);
    }
  }

  private settle(entry: Entry, end: PushEnd): void {
    const waiters = entry.waiters;
    entry.waiters = [];
    for (const waiter of waiters) waiter(end);
  }

  private wakeDrain(): void {
    const waiters = this.activeWaiters;
    this.activeWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private async run(itemId: string, entry: Entry): Promise<void> {
    const generation = this.generation;
    let end: PushEnd | 'transient';
    try {
      const payload = await this.source.build(itemId);
      if (payload === null) end = 'skipped';
      else if (generation !== this.generation) end = 'stopped';
      else {
        const result = await this.bridge.pushItem(payload);
        if (result.ok) end = 'done';
        else end = TRANSIENT_CODES.has(result.error.code) ? 'transient' : 'failed';
      }
    } catch {
      end = 'transient';
    }
    this.active -= 1;
    entry.inflight = false;
    if (generation !== this.generation) { this.wakeDrain(); return; }
    this.finish(itemId, entry, end);
    this.pump();
    this.wakeDrain();
  }

  private finish(itemId: string, entry: Entry, end: PushEnd | 'transient'): void {
    if (end === 'transient') {
      entry.failures += 1;
      if (entry.failures >= this.maxAttempts) { this.stats.gaveUp += 1; entry.failures = 0; end = 'gave-up'; }
      else { this.stats.retries += 1; this.schedule(itemId, entry, this.backoffMs(entry.failures)); return; }
    } else {
      entry.failures = 0;
      if (end === 'done') this.stats.pushed += 1;
      else if (end === 'skipped') this.stats.skipped += 1;
      else if (end === 'failed') this.stats.failed += 1;
    }
    if (entry.dirty) {
      // Something changed while this push ran (or while it was giving up): one more, after the usual quiet time. The waiters keep waiting for it.
      entry.dirty = false;
      this.schedule(itemId, entry, this.debounceMs);
      return;
    }
    this.settle(entry, end);
    if (entry.timer === null && !entry.queued) this.entries.delete(itemId);
  }

  /** Pushes one item now (no debounce) through the same limits and resolves with how it ended. */
  private pushNow(itemId: string): Promise<PushEnd> {
    if (!this.running) return Promise.resolve('stopped');
    const entry = this.entry(itemId);
    return new Promise<PushEnd>((resolve) => {
      entry.waiters.push(resolve);
      if (entry.inflight || entry.queued) return;
      if (entry.timer !== null) { this.timers.clearTimeout(entry.timer); entry.timer = null; }
      this.enqueue(itemId, entry);
    });
  }

  private async runInitialSync(grantId: string, restart: boolean, slot: { again: boolean }): Promise<MirrorInitialSyncOutcome> {
    const generation = this.generation;
    let restartNext = restart;
    for (;;) {
      const outcome = await this.initialPass(grantId, restartNext, generation);
      if (outcome !== 'done' || !slot.again || generation !== this.generation) return outcome;
      slot.again = false;
      restartNext = true;
    }
  }

  private async initialPass(grantId: string, restart: boolean, generation: number): Promise<MirrorInitialSyncOutcome> {
    let completedThrough: string | undefined;
    let restartNow = restart;
    let sawDone = false;
    for (;;) {
      if (generation !== this.generation) return 'stopped';
      let batch: DesktopMirrorInitialBatch;
      try {
        const answer = await this.bridge.initialSync({ grantId, limit: this.batchLimit, ...(completedThrough === undefined ? {} : { completedThrough }), ...(restartNow ? { restart: true } : {}) });
        if (!answer.ok) return 'error';
        batch = answer.result;
      } catch {
        return 'error';
      }
      restartNow = false;
      if (generation !== this.generation) return 'stopped';
      const ids = batch.itemIds;
      if (ids.length === 0) return batch.done ? 'done' : 'stalled';
      // The cursor must move: a batch that starts at or before what is done would loop forever.
      if (completedThrough !== undefined && ids[0] !== undefined && ids[0] <= completedThrough) return 'stalled';
      if (sawDone) return 'stalled';
      const ends = await Promise.all(ids.map((id) => this.pushNow(id)));
      if (generation !== this.generation || ends.includes('stopped')) return 'stopped';
      let last: string | undefined;
      let stalled = false;
      for (let i = 0; i < ids.length; i += 1) {
        if (ends[i] === 'gave-up') { stalled = true; break; }
        last = ids[i];
      }
      if (last !== undefined) completedThrough = last;
      if (stalled) return 'stalled';
      if (batch.done) sawDone = true;
      await this.yieldNow();
    }
  }
}
