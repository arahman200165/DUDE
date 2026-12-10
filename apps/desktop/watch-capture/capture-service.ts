import type { CaptureExistingPreview, CaptureImportResult, FolderCapturePhase, FolderCaptureStatus } from '@dude-devtools/contracts/fs/watch-types';
import type { WatchJournalCounts } from '@dude-devtools/contracts';
import { ConfirmationStore, digestOf } from '../mutation-core';
import type { StoredPlanBase } from '../mutation-core';
import { createCaptureFilter } from './capture-settings';
import type { CaptureFilter } from './capture-settings';
import { CaptureRootUnavailableError, CaptureUnavailableError } from './capture-engine';
import type { CaptureEngine, CaptureFolderRef, CapturePort, ScanCursor } from './capture-engine';
import type { CaptureFs } from './capture-fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

/**
 * Per-folder orchestration of Capture to SaveSphere (32-SS3, Milestone 910, PD-194): what runs when, never what a scan does (that is `capture-engine.ts`). No Electron here.
 *
 * - `attach` starts a folder: a first run records the files that are already there (`baseline`, nothing is sent), every later start runs the catch-up `reconcile`; a failed run (the Agent is
 *   not up yet, the drive is unplugged) is retried with a growing delay.
 * - `notify` takes a path the watcher reported and lets it settle: it is captured only after its size AND mtime stayed the same across two checks one settle period apart and its mtime is older
 *   than that period, so a file still being written is not captured half way. A change that cannot be sent yet (locked by an antivirus scanner, the queue full) is retried after 30 s, 2 min
 *   and 10 min; after that the next reconcile (every start, every wake from sleep, every watcher overflow) picks it up.
 * - `preview` and `importExisting` are the owner's two steps for the files that were already there: the preview counts and sends nothing and returns a single-use, 60 second, window-bound
 *   token (`ConfirmationStore`); only a call with that token sends. The class of that action is `remote-write` (it writes to the Hub, never to the file system).
 */

export const SETTLE_MS = 2_000;
export const MAX_SETTLE_CHECKS = 300;
export const LIVE_RETRY_MS: readonly number[] = [30_000, 120_000, 600_000];
export const SCAN_RETRY_MS: readonly number[] = [30_000, 120_000, 600_000, 1_800_000];
export const IMPORT_TOKEN_TTL_MS = 60_000;
/** The class of `importExisting` for the Destructive-Action Contract: it writes to the Hub; no source file is touched. */
export const IMPORT_EXISTING_CONSEQUENCE_CLASS = 'remote-write' as const;

export interface CaptureServiceDeps {
  engine: CaptureEngine;
  port: CapturePort;
  /** Read-only: only `lstat` is used (the settle checks). */
  fs: Pick<CaptureFs, 'lstat'>;
  /** Saves the main-owned facts of a folder (`captureBaselineAt`, `captureLastScanAt`) in the folders doc. */
  persist(folderId: string, patch: { baselineAt?: string; lastScanAt?: string }): Promise<void>;
  /** Something a status view shows changed (the caller schedules one broadcast). */
  onChange(): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  settleMs?: number;
  liveConcurrency?: number;
}

interface Pending { version: number; sig: string | null; checks: number; retries: number; timer: unknown; running: boolean }

interface Runtime {
  folder: CaptureFolderRef;
  filter: CaptureFilter;
  baselineDone: boolean;
  abort: AbortController;
  phase: FolderCapturePhase;
  scanning: Promise<void> | null;
  rescan: boolean;
  scanAttempts: number;
  scanTimer: unknown;
  cursor: ScanCursor | null;
  pending: Map<string, Pending>;
  lastScanAt: string | null;
  lastError: string | null;
  progress: { done: number; total: number | null } | null;
  counts: WatchJournalCounts | null;
  countsTimer: unknown;
  importing: boolean;
}

interface ImportPlan extends StoredPlanBase { nonce: string; folderId: string; files: number; bytes: number; noteFiles: number; settings: { include: readonly string[]; exclude: readonly string[]; maxFileBytes: number } }

const closedCode = (error: unknown): string => {
  if (error instanceof CaptureUnavailableError) return error.code;
  if (error instanceof CaptureRootUnavailableError) return 'folder-unavailable';
  return 'scan-failed';
};

export function createCaptureService(deps: CaptureServiceDeps) {
  const now = deps.now ?? ((): number => Date.now());
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number): unknown => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  const clearTimer = deps.clearTimer ?? ((h: unknown): void => clearTimeout(h as NodeJS.Timeout));
  const settleMs = deps.settleMs ?? SETTLE_MS;
  const liveConcurrency = deps.liveConcurrency ?? 3;
  const runtimes = new Map<string, Runtime>();
  const confirmations = new ConfirmationStore<ImportPlan>({ tokenTtlMs: IMPORT_TOKEN_TTL_MS, maxPlans: 20, maxTokens: 20 });
  let liveRunning = 0;
  const liveWaiting: Array<() => void> = [];

  const acquire = async (): Promise<void> => {
    if (liveRunning < liveConcurrency) { liveRunning += 1; return; }
    await new Promise<void>((resolve) => liveWaiting.push(resolve));
    liveRunning += 1;
  };
  const release = (): void => { liveRunning -= 1; liveWaiting.shift()?.(); };

  const absOf = (rt: Runtime, rel: string): string => join(rt.folder.root, ...rel.split('/'));
  const notify = (): void => deps.onChange();

  function refreshCounts(rt: Runtime): void {
    if (rt.countsTimer !== null) return;
    rt.countsTimer = setTimer(() => {
      rt.countsTimer = null;
      void deps.port.counts(rt.folder.id).then((counts) => { rt.counts = counts; notify(); }, () => { rt.lastError = rt.lastError ?? 'agent-unavailable'; notify(); });
    }, 1_000);
  }

  // ---- Scans -------------------------------------------------------------------------------------------------------------------

  function scheduleScanRetry(rt: Runtime): void {
    if (rt.abort.signal.aborted) return;
    const delay = SCAN_RETRY_MS[Math.min(rt.scanAttempts, SCAN_RETRY_MS.length - 1)] as number;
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
          const ctx = { signal: rt.abort.signal, onProgress: (done: number, total: number | null): void => { rt.progress = { done, total }; notify(); } };
          rt.phase = rt.baselineDone ? 'scanning' : 'baseline';
          notify();
          const summary = rt.baselineDone ? await deps.engine.reconcile(rt.folder, ctx, rt.cursor) : await deps.engine.baseline(rt.folder, ctx, rt.cursor);
          rt.cursor = summary.cursor;
          if (summary.complete) {
            if (!rt.baselineDone) { rt.baselineDone = true; await deps.persist(rt.folder.id, { baselineAt: new Date(now()).toISOString() }); }
            rt.lastScanAt = new Date(now()).toISOString();
            await deps.persist(rt.folder.id, { lastScanAt: rt.lastScanAt });
            rt.lastError = null;
            rt.scanAttempts = 0;
            if (summary.retry > 0) scheduleScanRetry(rt);
          } else if (!rt.abort.signal.aborted) rt.rescan = true;
        } while (rt.rescan && !rt.abort.signal.aborted);
      } catch (error) {
        rt.lastError = closedCode(error);
        scheduleScanRetry(rt);
      } finally {
        rt.phase = rt.abort.signal.aborted ? 'off' : 'idle';
        rt.progress = null;
        rt.scanning = null;
        refreshCounts(rt);
        notify();
      }
    })();
    return rt.scanning;
  }

  // ---- Live changes ------------------------------------------------------------------------------------------------------------

  function schedule(rt: Runtime, rel: string, entry: Pending, ms: number): void {
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.timer = setTimer(() => { entry.timer = null; void check(rt, rel, entry); }, ms);
  }

  async function check(rt: Runtime, rel: string, entry: Pending): Promise<void> {
    if (rt.abort.signal.aborted || rt.pending.get(rel) !== entry || entry.running) return;
    let stat = null;
    try { stat = await deps.fs.lstat(absOf(rt, rel)); } catch { stat = null; }
    if (stat !== null && stat.kind === 'file') {
      const sig = `${stat.size}:${stat.mtimeMs}`;
      const stable = entry.sig === sig && now() - stat.mtimeMs >= settleMs;
      if (!stable) {
        entry.sig = sig;
        entry.checks += 1;
        if (entry.checks > MAX_SETTLE_CHECKS) { rt.pending.delete(rel); notify(); return; } // never settles: the next reconcile looks again
        schedule(rt, rel, entry, settleMs);
        return;
      }
    }
    entry.running = true;
    const startedVersion = entry.version;
    await acquire();
    let next: 'done' | 'retry' | 'again' = 'done';
    try {
      const outcome = await deps.engine.processPath(rt.folder, rel);
      rt.lastError = null;
      if (outcome.kind === 'retry') next = 'retry';
      else if (entry.version !== startedVersion) next = 'again';
    } catch (error) {
      rt.lastError = closedCode(error);
      next = 'retry';
    } finally {
      release();
      entry.running = false;
    }
    if (rt.abort.signal.aborted) return;
    if (next === 'retry') {
      if (entry.retries < LIVE_RETRY_MS.length) schedule(rt, rel, entry, LIVE_RETRY_MS[entry.retries++] as number);
      else rt.pending.delete(rel); // the next reconcile retries it
    } else if (next === 'again') {
      entry.sig = null;
      entry.checks = 0;
      schedule(rt, rel, entry, settleMs);
    } else rt.pending.delete(rel);
    refreshCounts(rt);
    notify();
  }

  // ---- Public ------------------------------------------------------------------------------------------------------------------

  function attach(folder: CaptureFolderRef, state: { baselineDone: boolean; lastScanAt?: string | null }): void {
    void detach(folder.id);
    const rt: Runtime = {
      folder, filter: createCaptureFilter(folder.settings), baselineDone: state.baselineDone, abort: new AbortController(), phase: 'idle', scanning: null, rescan: false, scanAttempts: 0, scanTimer: null,
      cursor: null, pending: new Map(), lastScanAt: state.lastScanAt ?? null, lastError: null, progress: null, counts: null, countsTimer: null, importing: false,
    };
    runtimes.set(folder.id, rt);
    void runScan(rt);
    refreshCounts(rt);
  }

  /** Stops a folder's capture (turned off, removed, forgotten, quitting). `forget` also clears its journal rows (never a captured item). */
  async function detach(folderId: string, options: { forget?: boolean } = {}): Promise<void> {
    const rt = runtimes.get(folderId);
    if (rt === undefined) { if (options.forget) await deps.port.forget(folderId).catch(() => 0); return; }
    runtimes.delete(folderId);
    rt.abort.abort();
    for (const t of [rt.scanTimer, rt.countsTimer]) if (t !== null) clearTimer(t);
    for (const entry of rt.pending.values()) if (entry.timer !== null) clearTimer(entry.timer);
    rt.pending.clear();
    confirmations.deletePlan(`import-${folderId}`);
    if (options.forget) await deps.port.forget(folderId).catch(() => 0);
    notify();
  }

  function onChange(folder: CaptureFolderRef, rel: string): void {
    const rt = runtimes.get(folder.id);
    if (rt === undefined || rt.abort.signal.aborted || rt.filter.excluded(rel)) return;
    const entry = rt.pending.get(rel) ?? { version: 0, sig: null, checks: 0, retries: 0, timer: null, running: false };
    entry.version += 1;
    entry.sig = null;
    entry.checks = 0;
    rt.pending.set(rel, entry);
    if (!entry.running) schedule(rt, rel, entry, settleMs);
  }

  /** The watcher overflowed, the computer woke up or the Agent came back: compare the disk with the journal again. */
  function rescan(folderId: string): void {
    const rt = runtimes.get(folderId);
    if (rt !== undefined) void runScan(rt);
  }

  function status(folderId: string, enabled: boolean, workLabel?: boolean): FolderCaptureStatus {
    const rt = runtimes.get(folderId);
    const by = rt?.counts?.byOutcome;
    return {
      folderId, enabled, workLabel: workLabel ?? rt?.counts?.workDevice ?? false, phase: rt === undefined ? (enabled ? 'unavailable' : 'off') : rt.lastError === 'folder-unavailable' ? 'unavailable' : rt.phase,
      captured: (by?.captured ?? 0) + (by?.['new-version'] ?? 0) + (by?.unchanged ?? 0), newVersions: by?.['new-version'] ?? 0, skipped: by?.skipped ?? 0, failed: by?.failed ?? 0, gone: by?.gone ?? 0,
      existingNotImported: by?.baseline ?? 0, pending: rt?.pending.size ?? 0, lastScanAt: rt?.lastScanAt ?? null, lastError: rt?.lastError ?? null, progress: rt?.progress ?? null,
    };
  }

  /** Counts straight from the Agent (an owner asked); falls back to the cache when the Agent cannot answer. */
  async function freshStatus(folderId: string, enabled: boolean): Promise<FolderCaptureStatus> {
    const rt = runtimes.get(folderId);
    if (rt !== undefined) {
      try { rt.counts = await deps.port.counts(folderId); } catch { rt.lastError = rt.lastError ?? 'agent-unavailable'; }
    }
    return status(folderId, enabled);
  }

  async function preview(folder: CaptureFolderRef, ownerId: number): Promise<CaptureExistingPreview> {
    const rt = runtimes.get(folder.id);
    if (rt === undefined) throw new Error('Turn on Capture to SaveSphere for this folder first.');
    if (!rt.baselineDone) throw new Error('DUDE-DevTools is still listing the files that are already in this folder. Try again in a moment.');
    const counts = await deps.engine.previewExisting(folder, { signal: rt.abort.signal });
    const settings = { include: folder.settings.include, exclude: folder.settings.exclude, maxFileBytes: folder.settings.maxFileBytes };
    const planId = `import-${folder.id}`;
    const expires = now() + IMPORT_TOKEN_TTL_MS;
    const nonce = randomUUID();
    confirmations.deletePlan(planId);
    confirmations.addPlan({ id: planId, ownerId, expires, nonce, digest: digestOf({ nonce, folderId: folder.id, files: counts.files, bytes: counts.bytes, noteFiles: counts.noteFiles, settings }), folderId: folder.id, files: counts.files, bytes: counts.bytes, noteFiles: counts.noteFiles, settings });
    const issued = confirmations.issueToken(ownerId, planId);
    if (!issued.ok) throw new Error(issued.error);
    return { folderId: folder.id, token: issued.token, expiresAt: issued.expiresAt, files: counts.files, bytes: counts.bytes, noteFiles: counts.noteFiles, skippedTooLarge: counts.skippedTooLarge, skippedOther: counts.skippedOther, samples: counts.samples, truncated: counts.truncated, consequence: IMPORT_EXISTING_CONSEQUENCE_CLASS };
  }

  /** Sends the existing files. Needs the token a preview issued to the same window (single use); refuses when the folder's capture settings changed since. */
  async function importExisting(folder: CaptureFolderRef, ownerId: number, token: unknown): Promise<CaptureImportResult> {
    const rt = runtimes.get(folder.id);
    if (rt === undefined) throw new Error('Turn on Capture to SaveSphere for this folder first.');
    const plan = confirmations.consume(ownerId, `import-${folder.id}`, token);
    confirmations.deletePlan(plan.id);
    const current = { include: folder.settings.include, exclude: folder.settings.exclude, maxFileBytes: folder.settings.maxFileBytes };
    if (plan.folderId !== folder.id || digestOf({ nonce: plan.nonce, folderId: folder.id, files: plan.files, bytes: plan.bytes, noteFiles: plan.noteFiles, settings: current }) !== plan.digest) throw new Error('The capture settings changed after the preview. Preview again.');
    if (rt.importing) throw new Error('An import is already running for this folder.');
    rt.importing = true;
    rt.phase = 'importing';
    notify();
    try {
      const result = await deps.engine.importExisting(folder, { signal: rt.abort.signal, onProgress: (done, total) => { rt.progress = { done, total }; notify(); } }, plan.files);
      if (result.retry > 0) scheduleScanRetry(rt);
      return { folderId: folder.id, submitted: result.submitted, skipped: result.skipped, failed: result.failed };
    } catch (error) {
      rt.lastError = closedCode(error);
      throw error;
    } finally {
      rt.importing = false;
      rt.progress = null;
      rt.phase = rt.abort.signal.aborted ? 'off' : 'idle';
      refreshCounts(rt);
      notify();
    }
  }

  function stopAll(): void {
    for (const id of [...runtimes.keys()]) void detach(id);
  }

  return { attach, detach, notifyChange: onChange, rescan, status, freshStatus, preview, importExisting, stopAll, has: (folderId: string): boolean => runtimes.has(folderId) };
}

export type CaptureService = ReturnType<typeof createCaptureService>;
