import type { GraphFetch } from '../../mail/graph/graph-oauth.js';

/**
 * The self-pacing of the Graph importers (32-SS3, Milestone 918, PD-197 importers 3 and 5). Microsoft allows an app 120 requests a minute and 400 an hour PER USER on OneNote (and one a second on a Teams chat),
 * five at a time, and its 429 answers carry NO `Retry-After`. So the importer never asks for more than the limits itself, and when Graph still answers 429 or 5xx it backs off exponentially with jitter and tries
 * again later, from the job queue, not by sleeping in a request.
 *
 * Everything here is pure over an injected clock, so a spec proves the limits on a fake clock with no real waiting: `GraphThrottle` is a sliding-window ledger (a request is allowed when fewer than `perMinute`
 * requests were made in the last minute and fewer than `perHour` in the last hour, and at least `minGapMs` after the previous one). The ledger is persisted per connection by the engine (the limit is per user, so
 * every run of a connection shares it), and a restart reloads it, so a restart can never lead to a burst.
 */
export const GRAPH_LIMIT_PER_MINUTE = 120;
export const GRAPH_LIMIT_PER_HOUR = 400;
export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
/** OneNote: four a second at most (the per-minute limit rules long before). */
export const ONENOTE_MIN_GAP_MS = 250;
/** Teams: one request a second per chat. */
export const TEAMS_MIN_GAP_MS = 1_100;
/** Jitter added to every wait so the requests of several runs do not line up (never subtracted: the limits stay hard). */
export const THROTTLE_JITTER_MS = 250;

export interface ThrottleOptions {
  perMinute?: number;
  perHour?: number;
  minGapMs?: number;
  jitterMs?: number;
  now: () => number;
  random?: () => number;
}

export class GraphThrottle {
  private readonly perMinute: number;
  private readonly perHour: number;
  private readonly minGapMs: number;
  private readonly jitterMs: number;
  private readonly random: () => number;
  /** Ascending instants (epoch ms) of the requests made, at most an hour old. */
  private readonly stamps: number[];

  constructor(private readonly options: ThrottleOptions, history: readonly number[] = []) {
    this.perMinute = options.perMinute ?? GRAPH_LIMIT_PER_MINUTE;
    this.perHour = options.perHour ?? GRAPH_LIMIT_PER_HOUR;
    this.minGapMs = options.minGapMs ?? ONENOTE_MIN_GAP_MS;
    this.jitterMs = options.jitterMs ?? THROTTLE_JITTER_MS;
    this.random = options.random ?? Math.random;
    this.stamps = [...history].sort((a, b) => a - b);
    this.prune();
  }

  private prune(): void {
    const floor = this.options.now() - HOUR_MS;
    let drop = 0;
    while (drop < this.stamps.length && this.stamps[drop]! <= floor) drop += 1;
    if (drop > 0) this.stamps.splice(0, drop);
  }

  /** Requests made in the last `windowMs`. */
  countIn(windowMs: number): number {
    const floor = this.options.now() - windowMs;
    let n = 0;
    for (let i = this.stamps.length - 1; i >= 0 && this.stamps[i]! > floor; i -= 1) n += 1;
    return n;
  }

  /** The earliest instant a request may be made: no sooner than the minute window, the hour window and the minimum gap allow. */
  allowedAt(): number {
    const n = this.stamps.length;
    let at = 0;
    if (n >= this.perMinute) at = Math.max(at, this.stamps[n - this.perMinute]! + MINUTE_MS);
    if (n >= this.perHour) at = Math.max(at, this.stamps[n - this.perHour]! + HOUR_MS);
    if (n > 0) at = Math.max(at, this.stamps[n - 1]! + this.minGapMs);
    return at;
  }

  /** Milliseconds to wait before the next request (0: now). A wait carries up to `jitterMs` of extra jitter. */
  waitMs(): number {
    this.prune();
    const wait = this.allowedAt() - this.options.now();
    return wait <= 0 ? 0 : Math.ceil(wait + this.random() * this.jitterMs);
  }

  /** Records a request made at `at` (call it at the moment the request is sent). */
  record(at: number): void {
    this.stamps.push(at);
    this.stamps.sort((a, b) => a - b);
    this.prune();
  }
}

/** Exponential backoff with equal jitter: 30 s, 1 min, 2 min, ... capped at 30 minutes. `step` is the number of consecutive failures so far (0: the first). */
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_CAP_MS = 30 * 60_000;
export function backoffDelayMs(step: number, random: () => number = Math.random, base = BACKOFF_BASE_MS, cap = BACKOFF_CAP_MS): number {
  const exp = Math.min(cap, base * 2 ** Math.max(0, Math.min(step, 30)));
  return Math.round(exp / 2 + random() * (exp / 2));
}

/** Requests and minutes the fetch of `pages` OneNote pages needs at the limits: a page and (an assumed average of) two resources each; the hour limit rules past 400 requests (about 7.5 hours for 3,000). */
export const ASSUMED_RESOURCES_PER_PAGE = 2;
export function estimateFetch(pages: number, resourcesPerPage = ASSUMED_RESOURCES_PER_PAGE): { requests: number; minutes: number } {
  const requests = Math.max(0, Math.floor(pages)) * (1 + resourcesPerPage);
  const minutes = requests <= GRAPH_LIMIT_PER_HOUR ? Math.ceil(requests / GRAPH_LIMIT_PER_MINUTE) : Math.ceil((requests * 60) / GRAPH_LIMIT_PER_HOUR);
  return { requests, minutes };
}

/** Thrown by the paced `fetch` when the wait is too long to sleep through; the Graph client turns any fetch failure into `unavailable`, so the engine reads `PacedFetch.yielded` to tell the two apart. */
export class ThrottleYield extends Error {
  constructor(readonly waitMs: number) {
    super('The request waits for the Graph limits.');
    this.name = 'ThrottleYield';
  }
}

export interface PacerOptions {
  throttle: GraphThrottle;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Longest wait slept through inside a slice; a longer one ends the slice and the job queues itself again. */
  maxInlineWaitMs: number;
  /** Persists one request instant (the ledger row). */
  persist: (at: number) => void;
}

export interface PacedFetch {
  fetch: (base: GraphFetch) => GraphFetch;
  /** Set when a request was held back for longer than `maxInlineWaitMs` (the wait in ms). */
  yielded: () => number | null;
  /** Requests sent through this pacer. */
  sent: () => number;
}

/** Wraps `fetch` so every request to Graph first waits for the throttle and is recorded, retries of the client included. */
export function createPacer(options: PacerOptions): PacedFetch {
  let yielded: number | null = null;
  let sent = 0;
  return {
    yielded: () => yielded,
    sent: () => sent,
    fetch: (base) => async (input, init) => {
      for (;;) {
        const wait = options.throttle.waitMs();
        if (wait <= 0) break;
        if (wait > options.maxInlineWaitMs) { yielded = wait; throw new ThrottleYield(wait); }
        await options.sleep(wait);
      }
      const at = options.now();
      options.throttle.record(at);
      options.persist(at);
      sent += 1;
      return base(input, init);
    },
  };
}
