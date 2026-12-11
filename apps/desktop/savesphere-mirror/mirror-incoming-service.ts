import { randomUUID } from 'node:crypto';
import type { DesktopMirrorIncomingEvent, DesktopMirrorIncomingResult, DesktopMirrorIncomingStatus } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { isMirrorSidecarPath, mirrorFoldKey } from '@dude-devtools/savesphere';
import { MirrorRootUnavailableError } from './mirror-incoming';
import type { MirrorIncoming, MirrorIncomingDraft, MirrorScanCursor } from './mirror-incoming';
import { resolveInRoot } from '../fs-paths';
import { MirrorPortError } from './mirror-ports';
import type { MirrorFs, MirrorGrant } from './mirror-ports';
import { isIncomingCandidate } from './mirror-incoming';

/**
 * Per-grant orchestration of the incoming side (32-SS3, Milestone 920, PD-195): WHEN things run, never what a scan or a decision is (that is `mirror-incoming.ts`). No Electron here, like
 * `capture-service.ts` which this follows.
 *
 *  - `attach` starts a grant: a catch-up scan at once (every start), a retry with a growing delay when it fails (the Agent is not up, the drive is unplugged), and a periodic reconcile (every 15 minutes).
 *  - `notifyChange` takes a path the watcher reported and lets it settle: it is read only after its size AND mtime were the same at two checks one settle period apart and its mtime is older than
 *    that period, so a writer still at work is never read half way. A path that is gone is reported only after a grace period and a second look (a rename shows as a delete first).
 *  - `rescan` is for a watcher overflow, a wake from sleep and the Agent coming back.
 *  - Events wait in a bounded queue (`takeIncoming` hands them to the renderer, which answers with `resolveIncoming`). A taken event nobody answers is offered again after two minutes. A queue
 *    overflow drops the newest and asks for a rescan once it has drained, so a change is never lost, only late.
 */

export const MIRROR_SETTLE_MS = 2_000;
export const MIRROR_GONE_GRACE_MS = 6_000;
export const MIRROR_MAX_SETTLE_CHECKS = 300;
export const MIRROR_RECONCILE_MS = 15 * 60_000;
export const MIRROR_SCAN_RETRY_MS: readonly number[] = [30_000, 120_000, 600_000, 1_800_000];
export const MIRROR_LIVE_RETRY_MS: readonly number[] = [30_000, 120_000, 600_000];
export const MIRROR_QUEUE_MAX = 2000;
export const MIRROR_TAKE_LIMIT_MAX = 50;
export const MIRROR_TAKE_BYTES_MAX = 8 * 1024 * 1024;
export const MIRROR_TAKEN_TIMEOUT_MS = 120_000;
export const MIRROR_RETRY_LIMIT = 3;

export interface MirrorIncomingServiceDeps {
  incoming: MirrorIncoming;
  fs: Pick<MirrorFs, 'lstat'>;
  /** Runs `work` after everything queued for the grant before it (the outgoing pushes use the same queue). */
  exclusive<T>(grantId: string, work: () => Promise<T>): Promise<T>;
  /** Events are waiting for `takeIncoming`. */
  onReady(): void;
  /** A status value changed. */
  onChange(): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  settleMs?: number;
  graceMs?: number;
  reconcileMs?: number;
}

interface Pending { version: number; sig: string | null; checks: number; retries: number; timer: unknown; running: boolean; goneSince: number | null }
interface Queued { id: string; grant: MirrorGrant; draft: MirrorIncomingDraft; state: 'queued' | 'taken'; takenAt: number; attempts: number; notBefore: number }
interface Runtime {
  grant: MirrorGrant;
  abort: AbortController;
  phase: DesktopMirrorIncomingStatus['phase'];
  scanning: Promise<void> | null;
  rescan: boolean;
  scanAttempts: number;
  scanTimer: unknown;
  reconcileTimer: unknown;
  cursor: MirrorScanCursor | null;
  pending: Map<string, Pending>;
  tooLarge: Set<string>;
  /** Edits seen to the read-only ink and image SVG sidecars (Milestone 969): counted, never read. */
  sidecarEditsIgnored: number;
  lastScanAt: string | null;
  lastError: DesktopMirrorIncomingStatus['lastError'];
  progress: { done: number; total: number | null } | null;
  overflowed: boolean;
}

export function createMirrorIncomingService(deps: MirrorIncomingServiceDeps) {
  const now = deps.now ?? ((): number => Date.now());
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number): unknown => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  const clearTimer = deps.clearTimer ?? ((h: unknown): void => clearTimeout(h as NodeJS.Timeout));
  const settleMs = deps.settleMs ?? MIRROR_SETTLE_MS;
  const graceMs = deps.graceMs ?? MIRROR_GONE_GRACE_MS;
  const reconcileMs = deps.reconcileMs ?? MIRROR_RECONCILE_MS;
  const runtimes = new Map<string, Runtime>();
  const queue = new Map<string, Queued>();

  const closedError = (error: unknown): DesktopMirrorIncomingStatus['lastError'] => (error instanceof MirrorRootUnavailableError ? 'folder-unavailable' : error instanceof MirrorPortError ? 'agent-unavailable' : 'scan-failed');

  // ---- the queue -----------------------------------------------------------------------------------------------------------------------

  const hasPending = (grantId: string, itemId: string): boolean => { for (const q of queue.values()) if (q.grant.id === grantId && q.draft.itemId === itemId) return true; return false; };

  function emit(grant: MirrorGrant, draft: MirrorIncomingDraft): void {
    const rt = runtimes.get(grant.id);
    if (rt === undefined || rt.abort.signal.aborted) return;
    // the newest report of a path replaces one that has not been handed out yet
    for (const [id, q] of queue) if (q.state === 'queued' && q.grant.id === grant.id && mirrorFoldKey(q.draft.path) === mirrorFoldKey(draft.path)) queue.delete(id);
    // a second rename of one item is a copy, not a second move
    let next = draft;
    if (draft.kind === 'renamed' && draft.itemId !== null && hasPending(grant.id, draft.itemId)) next = { ...draft, kind: 'new', oldPath: null, itemId: null, journalState: null, baseBody: null, frontMatterRaw: null };
    if (queue.size >= MIRROR_QUEUE_MAX) { rt.overflowed = true; return; }
    const id = randomUUID();
    queue.set(id, { id, grant, draft: next, state: 'queued', takenAt: 0, attempts: 0, notBefore: 0 });
    deps.onReady();
    deps.onChange();
  }

  const noteTooLarge = (grantId: string, path: string): void => { runtimes.get(grantId)?.tooLarge.add(mirrorFoldKey(path)); };

  // ---- scans ---------------------------------------------------------------------------------------------------------------------------

  function scheduleScanRetry(rt: Runtime): void {
    if (rt.abort.signal.aborted) return;
    const delay = MIRROR_SCAN_RETRY_MS[Math.min(rt.scanAttempts, MIRROR_SCAN_RETRY_MS.length - 1)] as number;
    rt.scanAttempts += 1;
    if (rt.scanTimer !== null) clearTimer(rt.scanTimer);
    rt.scanTimer = setTimer(() => { rt.scanTimer = null; void runScan(rt); }, delay);
  }

  function runScan(rt: Runtime): Promise<void> {
    if (rt.scanning !== null) { rt.rescan = true; return rt.scanning; }
    rt.scanning = (async () => {
      try {
        do {
          rt.rescan = false;
          if (rt.abort.signal.aborted) return;
          rt.phase = 'scanning';
          deps.onChange();
          const summary = await deps.incoming.scan(rt.grant, { signal: rt.abort.signal, onProgress: (done, total) => { rt.progress = { done, total }; deps.onChange(); } }, rt.cursor);
          rt.cursor = summary.cursor;
          if (summary.complete) {
            rt.lastScanAt = new Date(now()).toISOString();
            rt.lastError = null;
            rt.scanAttempts = 0;
            if (summary.retry > 0) scheduleScanRetry(rt);
          } else if (!rt.abort.signal.aborted) rt.rescan = true;
        } while (rt.rescan && !rt.abort.signal.aborted);
      } catch (error) {
        rt.lastError = closedError(error);
        scheduleScanRetry(rt);
      } finally {
        rt.phase = rt.abort.signal.aborted ? 'off' : rt.lastError === 'folder-unavailable' ? 'unavailable' : 'watching';
        rt.progress = null;
        rt.scanning = null;
        if (rt.overflowed && queue.size < MIRROR_QUEUE_MAX / 2) { rt.overflowed = false; rt.rescan = false; rt.scanTimer ??= setTimer(() => { rt.scanTimer = null; void runScan(rt); }, 5_000); }
        deps.onChange();
      }
    })();
    return rt.scanning;
  }

  // ---- live changes --------------------------------------------------------------------------------------------------------------------

  function schedule(rt: Runtime, rel: string, entry: Pending, ms: number): void {
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.timer = setTimer(() => { entry.timer = null; void check(rt, rel, entry); }, ms);
  }

  async function check(rt: Runtime, rel: string, entry: Pending): Promise<void> {
    if (rt.abort.signal.aborted || rt.pending.get(rel) !== entry || entry.running) return;
    let stat = null;
    const abs = resolveInRoot(rt.grant.root, rel);
    try { stat = abs === null ? null : await deps.fs.lstat(abs); } catch { stat = null; }
    if (stat !== null && stat.kind === 'file') {
      const sig = `${stat.size}:${stat.mtimeMs}`;
      const stable = entry.sig === sig && now() - stat.mtimeMs >= settleMs;
      if (!stable) {
        entry.sig = sig;
        entry.checks += 1;
        if (entry.checks > MIRROR_MAX_SETTLE_CHECKS) { rt.pending.delete(rel); deps.onChange(); return; } // never settles: the next reconcile looks again
        schedule(rt, rel, entry, settleMs);
        return;
      }
      entry.goneSince = null;
    }
    entry.running = true;
    const startedVersion = entry.version;
    let next: 'done' | 'retry' | 'again' | 'grace' = 'done';
    try {
      const outcome = await deps.exclusive(rt.grant.id, () => deps.incoming.processPath(rt.grant, rel));
      rt.lastError = null;
      if (outcome.kind === 'retry') next = 'retry';
      else if (outcome.kind === 'rescan') void runScan(rt);
      else if (outcome.kind === 'gone-candidate') {
        entry.goneSince ??= now();
        if (now() - entry.goneSince >= graceMs) {
          const confirmed = await deps.exclusive(rt.grant.id, () => deps.incoming.confirmGone(rt.grant, rel));
          void confirmed;
        } else next = 'grace';
      } else if (entry.version !== startedVersion) next = 'again';
    } catch (error) {
      rt.lastError = closedError(error);
      next = 'retry';
    } finally { entry.running = false; }
    if (rt.abort.signal.aborted) return;
    if (next === 'retry') {
      if (entry.retries < MIRROR_LIVE_RETRY_MS.length) schedule(rt, rel, entry, MIRROR_LIVE_RETRY_MS[entry.retries++] as number);
      else rt.pending.delete(rel); // the next reconcile retries it
    } else if (next === 'grace') schedule(rt, rel, entry, graceMs);
    else if (next === 'again') { entry.sig = null; entry.checks = 0; schedule(rt, rel, entry, settleMs); }
    else rt.pending.delete(rel);
    deps.onChange();
  }

  // ---- public ----------------------------------------------------------------------------------------------------------------------------

  function attach(grant: MirrorGrant): void {
    void detach(grant.id);
    const rt: Runtime = {
      grant, abort: new AbortController(), phase: 'scanning', scanning: null, rescan: false, scanAttempts: 0, scanTimer: null, reconcileTimer: null, cursor: null, pending: new Map(), tooLarge: new Set(), sidecarEditsIgnored: 0,
      lastScanAt: null, lastError: null, progress: null, overflowed: false,
    };
    runtimes.set(grant.id, rt);
    const tick = (): void => { if (rt.abort.signal.aborted) return; void runScan(rt); rt.reconcileTimer = setTimer(tick, reconcileMs); };
    rt.reconcileTimer = setTimer(tick, reconcileMs);
    void runScan(rt);
  }

  /** Stops a grant (revoked, quitting). Queued events of the grant are dropped; nothing on disk or in the journal changes. */
  function detach(grantId: string): void {
    const rt = runtimes.get(grantId);
    if (rt === undefined) return;
    runtimes.delete(grantId);
    rt.abort.abort();
    for (const t of [rt.scanTimer, rt.reconcileTimer]) if (t !== null) clearTimer(t);
    for (const entry of rt.pending.values()) if (entry.timer !== null) clearTimer(entry.timer);
    rt.pending.clear();
    for (const [id, q] of queue) if (q.grant.id === grantId) queue.delete(id);
    deps.onChange();
  }

  /** The watcher saw something at `rel` (relative, `/`-separated). */
  function notifyChange(grantId: string, rel: string): void {
    const rt = runtimes.get(grantId);
    if (rt === undefined || rt.abort.signal.aborted || rel.length === 0) return;
    if (isMirrorSidecarPath(rel)) { rt.sidecarEditsIgnored += 1; return; } // read-only: the next push restores the document's SVG
    const looksLikeNote = isIncomingCandidate(rel);
    const last = rel.split('/').pop() as string;
    if (!looksLikeNote && (last.includes('.') || last.startsWith('.'))) return; // not a note, not a folder: nothing to look at
    const entry = rt.pending.get(rel) ?? { version: 0, sig: null, checks: 0, retries: 0, timer: null, running: false, goneSince: null };
    entry.version += 1;
    entry.sig = null;
    entry.checks = 0;
    rt.pending.set(rel, entry);
    if (!entry.running) schedule(rt, rel, entry, settleMs);
  }

  /** The watcher overflowed, the computer woke up or the Agent came back: compare the folder with the journal again. */
  function rescan(grantId: string): void {
    const rt = runtimes.get(grantId);
    if (rt !== undefined) { rt.cursor = null; void runScan(rt); }
  }

  /** Hands out up to `limit` events (and at most 8 MiB of text). Events that no longer hold are dropped. */
  async function take(limit: number): Promise<{ events: DesktopMirrorIncomingEvent[]; remaining: number }> {
    const t = now();
    for (const q of queue.values()) if (q.state === 'taken' && t - q.takenAt > MIRROR_TAKEN_TIMEOUT_MS) { q.state = 'queued'; q.attempts += 1; }
    const events: DesktopMirrorIncomingEvent[] = [];
    let bytes = 0;
    for (const q of [...queue.values()]) {
      if (events.length >= Math.min(limit, MIRROR_TAKE_LIMIT_MAX)) break;
      if (q.state !== 'queued' || q.notBefore > t) continue;
      if (q.attempts > MIRROR_RETRY_LIMIT) { queue.delete(q.id); continue; }
      const size = q.draft.fileText === null ? 0 : q.draft.fileText.length * 2;
      if (events.length > 0 && bytes + size > MIRROR_TAKE_BYTES_MAX) break;
      let holds = true;
      try { holds = q.draft.kind === 'changed' || q.draft.kind === 'new' ? true : await deps.incoming.stillHolds(q.grant, q.draft); } catch { holds = false; }
      if (!holds || queue.get(q.id) !== q) { queue.delete(q.id); continue; }
      q.state = 'taken';
      q.takenAt = t;
      bytes += size;
      const { readAt: _readAt, ...event } = q.draft;
      events.push({ ...event, eventId: q.id });
    }
    let remaining = 0;
    for (const q of queue.values()) if (q.state === 'queued') remaining += 1;
    return { events, remaining };
  }

  /** The renderer's answer. An unknown or already answered event is a no-op (an answer can arrive twice). */
  async function resolve(result: DesktopMirrorIncomingResult): Promise<void> {
    const q = queue.get(result.eventId);
    if (q === undefined || q.state !== 'taken') return;
    let outcome: 'done' | 'retry' = 'done';
    try { outcome = await deps.exclusive(q.grant.id, () => deps.incoming.applyResult(q.grant, q.draft, result)); } catch { outcome = 'retry'; }
    if (outcome === 'retry') {
      q.attempts += 1;
      if (q.attempts > MIRROR_RETRY_LIMIT) queue.delete(q.id); // the next reconcile reports it again
      else { q.state = 'queued'; q.notBefore = now() + 30_000 * q.attempts; }
    } else queue.delete(q.id);
    deps.onChange();
    for (const other of queue.values()) if (other.state === 'queued') { deps.onReady(); break; }
  }

  function status(grantId: string): { incoming: DesktopMirrorIncomingStatus; tooLarge: number; sidecarEditsIgnored: number } {
    const rt = runtimes.get(grantId);
    let waiting = 0;
    for (const q of queue.values()) if (q.grant.id === grantId) waiting += 1;
    if (rt === undefined) return { incoming: { phase: 'off', pending: waiting, lastScanAt: null, progress: null, lastError: null }, tooLarge: 0, sidecarEditsIgnored: 0 };
    return { incoming: { phase: rt.phase, pending: rt.pending.size + waiting, lastScanAt: rt.lastScanAt, progress: rt.progress, lastError: rt.lastError }, tooLarge: rt.tooLarge.size, sidecarEditsIgnored: rt.sidecarEditsIgnored };
  }

  return { attach, detach, notifyChange, rescan, take, resolve, status, hasPending, emit, noteTooLarge, stopAll: (): void => { for (const id of [...runtimes.keys()]) detach(id); }, has: (grantId: string): boolean => runtimes.has(grantId), queued: (): number => queue.size };
}

export type MirrorIncomingService = ReturnType<typeof createMirrorIncomingService>;
