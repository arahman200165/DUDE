import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { FolderCaptureSettings } from '@dude-devtools/contracts/fs/watch-types';
import type { WatchCaptureParams, WatchCaptureResult, WatchJournalCounts, WatchJournalReason, WatchJournalRecord } from '@dude-devtools/contracts';
import { isNoteName, createCaptureFilter } from './capture-settings';
import { CaptureReadError } from './capture-fs';
import type { CaptureFs, CaptureStat } from './capture-fs';

/**
 * The watched-folder capture engine (32-SS3, Milestone 910, PD-184, PD-185, PD-194). Pure orchestration over two injected ports: a READ-ONLY file system (`capture-fs.ts`) and the
 * Device Agent (`CapturePort`: the journal and the capture queue). It imports no Electron and no `node:fs`: it cannot write, move or delete a source file, and a spec scans this
 * file for exactly that.
 *
 * Three jobs, all bounded (batches of at most 200 files, at most `concurrency` files read at once, the event loop yielded between batches, the walk resumable from a cursor):
 * - `baseline`: when capture is turned on, record the files that are already there as `baseline` (nothing is sent: importing them is the owner's explicit `importExisting`);
 * - `reconcile`: compare the disk with the journal (new file; changed file by size and mtime, then SHA-256; a file that disappeared is only journaled `gone`), so changes made while DUDE-DevTools
 *   was closed are captured at the next start;
 * - `processPath`: one settled live change from the watcher.
 * A file is captured only after it was read, hashed and found unchanged (size and mtime) after the read, so a half-written file is never captured; an over-limit file is journaled
 * `skipped` (`size-limit`) and never opened; a link is journaled `skipped` (`link`) and never followed.
 */

export class CapturePortError extends Error {
  constructor(readonly code: string, message = code) { super(message); this.name = 'CapturePortError'; }
}
/** Thrown when the Device Agent cannot be reached: a scan stops and the service tries again later. Nothing was lost (the journal only advances after the Agent answers). */
export class CaptureUnavailableError extends Error {
  constructor(readonly code: string = 'agent-unavailable') { super(code); this.name = 'CaptureUnavailableError'; }
}
/** Thrown when the watched folder itself cannot be read (an unplugged drive, a dropped share): nothing is marked `gone`. */
export class CaptureRootUnavailableError extends Error {
  constructor() { super('folder-unavailable'); this.name = 'CaptureRootUnavailableError'; }
}

export interface CapturePort {
  lookup(folderId: string, paths: string[]): Promise<WatchJournalRecord[]>;
  page(folderId: string, after: string | null, limit: number): Promise<{ entries: WatchJournalRecord[]; next: string | null }>;
  record(folderId: string, entries: WatchJournalRecord[]): Promise<void>;
  forget(folderId: string, path?: string): Promise<number>;
  counts(folderId: string): Promise<WatchJournalCounts>;
  capture(params: WatchCaptureParams): Promise<WatchCaptureResult>;
}

export interface CaptureFolderRef {
  readonly id: string;
  /** The folder's absolute path (normalized). */
  readonly root: string;
  readonly settings: FolderCaptureSettings;
}

export interface EngineOptions {
  fs: CaptureFs;
  port: CapturePort;
  concurrency?: number;
  batchSize?: number;
  /** Lets the event loop breathe between batches. */
  yieldNow?: () => Promise<void>;
  /** The most files a preview examines before it says `truncated`. */
  previewLimit?: number;
}

export interface RunContext {
  signal: AbortSignal;
  onProgress?: (done: number, total: number | null) => void;
}

export interface ScanCursor { readonly dirs: readonly string[] }

export interface ScanSummary {
  examined: number;
  baseline: number;
  captured: number;
  newVersions: number;
  unchanged: number;
  skipped: number;
  failed: number;
  gone: number;
  /** Files that could not be settled or sent right now (unstable, locked, queue full): look again later. */
  retry: number;
  complete: boolean;
  cursor: ScanCursor | null;
}

export type PathOutcome =
  | { kind: 'done' }
  | { kind: 'ignored' }
  | { kind: 'gone' }
  | { kind: 'retry'; reason: 'unstable' | 'locked' | 'queue-full' | 'changed-while-reading' };

export interface ExistingCounts {
  files: number;
  bytes: number;
  noteFiles: number;
  skippedTooLarge: number;
  skippedOther: number;
  samples: string[];
  truncated: boolean;
}

export const NOTE_MAX_BYTES = 256 * 1024;
/** Codes that mean the Agent could not be reached (as opposed to the Agent refusing this one file). */
const TRANSPORT_CODES: ReadonlySet<string> = new Set(['unavailable', 'no-device', 'timeout', 'internal', 'agent-exited']);
const BATCH_DEFAULT = 200;
const PAGE = 500;

interface Candidate { rel: string; stat: CaptureStat }

const emptySummary = (): ScanSummary => ({ examined: 0, baseline: 0, captured: 0, newVersions: 0, unchanged: 0, skipped: 0, failed: 0, gone: 0, retry: 0, complete: true, cursor: null });
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const hasContent = (row: WatchJournalRecord | undefined): row is WatchJournalRecord & { contentHash: string } => row !== undefined && row.contentHash !== null;
const WAS_CAPTURED: ReadonlySet<string> = new Set(['captured', 'new-version', 'unchanged', 'gone']);

function decodeUtf8(bytes: Uint8Array): string | null {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
}

async function mapLimit<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) { const item = items[next++] as T; await work(item); }
  });
  await Promise.all(lanes);
}

export function createCaptureEngine(options: EngineOptions) {
  const { fs, port } = options;
  const concurrency = options.concurrency ?? 3;
  const batchSize = Math.min(BATCH_DEFAULT, options.batchSize ?? BATCH_DEFAULT);
  const yieldNow = options.yieldNow ?? ((): Promise<void> => new Promise((resolve) => setImmediate(resolve)));
  const previewLimit = options.previewLimit ?? 200_000;

  const absOf = (folder: CaptureFolderRef, rel: string): string => join(folder.root, ...rel.split('/'));

  async function recordAll(folderId: string, entries: WatchJournalRecord[]): Promise<void> {
    for (let i = 0; i < entries.length; i += 200) await guard(() => port.record(folderId, entries.slice(i, i + 200)));
  }
  /** Port calls that cannot reach the Agent stop the run with one closed error. */
  async function guard<T>(call: () => Promise<T>): Promise<T> {
    try { return await call(); } catch (error) {
      if (error instanceof CapturePortError && !TRANSPORT_CODES.has(error.code)) throw error;
      throw new CaptureUnavailableError(error instanceof CapturePortError && error.code === 'no-device' ? 'no-device' : 'agent-unavailable');
    }
  }

  const record = (rel: string, stat: Pick<CaptureStat, 'size' | 'mtimeMs'>, outcome: WatchJournalRecord['outcome'], extra: Partial<WatchJournalRecord> = {}): WatchJournalRecord =>
    ({ path: rel, size: stat.size, mtimeMs: stat.mtimeMs, contentHash: null, outcome, reason: null, capturedKey: null, ...extra });
  const skip = (rel: string, stat: Pick<CaptureStat, 'size' | 'mtimeMs'>, reason: WatchJournalReason, hash: string | null = null): WatchJournalRecord => record(rel, stat, 'skipped', { reason, contentHash: hash });

  // ---- The walk -------------------------------------------------------------------------------------------------------------

  /**
   * Visits every file of the folder (excluded names and folders never entered, links reported not followed) in batches, yielding the event loop between them. A folder that cannot
   * be read at its root throws `CaptureRootUnavailableError`. Aborting returns a cursor of the folders not finished yet.
   */
  async function walk(folder: CaptureFolderRef, ctx: RunContext, visit: (batch: Candidate[]) => Promise<void>, resume?: ScanCursor | null, maxEntries = Number.POSITIVE_INFINITY): Promise<{ examined: number; complete: boolean; cursor: ScanCursor | null; truncated: boolean }> {
    const filter = createCaptureFilter(folder.settings);
    const stack: string[] = resume ? [...resume.dirs] : [''];
    let examined = 0;
    let batch: Candidate[] = [];
    /** The folders the files of the unflushed batch came from. */
    let batchDirs = new Set<string>();
    /** Folders whose files may not all have been visited because the run was aborted while (or before) their batch ran: the cursor keeps them, so a resume looks at them again. */
    const unfinished = new Set<string>();
    let truncated = false;
    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      const current = batch;
      const dirs = batchDirs;
      batch = [];
      batchDirs = new Set();
      await visit(current);
      // A visit that ran under an aborted signal may have left files of its batch untouched, and their folders are no longer on the stack.
      if (ctx.signal.aborted) for (const dir of dirs) unfinished.add(dir);
      await yieldNow();
    };
    const cursorOf = (): ScanCursor => ({ dirs: [...new Set([...unfinished, ...stack])] });
    while (stack.length > 0) {
      if (ctx.signal.aborted) { await flush(); return { examined, complete: false, cursor: cursorOf(), truncated }; }
      const rel = stack.pop() as string;
      let entries;
      try { entries = await fs.readdir(rel === '' ? folder.root : absOf(folder, rel)); } catch (error) {
        if (rel === '') throw error instanceof CaptureReadError ? new CaptureRootUnavailableError() : error;
        continue; // a subfolder that cannot be listed right now is looked at again at the next scan
      }
      const files: Array<{ rel: string; kind: 'file' | 'link' | 'other' }> = [];
      for (const entry of entries) {
        const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
        if (filter.excluded(childRel)) continue;
        if (entry.kind === 'dir') { stack.push(childRel); continue; }
        if (!filter.included(childRel)) continue;
        files.push({ rel: childRel, kind: entry.kind });
      }
      const stats: Array<Candidate | null> = new Array<Candidate | null>(files.length).fill(null);
      await mapLimit(files.map((f, i) => ({ f, i })), 8, async ({ f, i }) => {
        if (f.kind !== 'file') { stats[i] = { rel: f.rel, stat: { size: 0, mtimeMs: 0, kind: f.kind } }; return; }
        try {
          const stat = await fs.lstat(absOf(folder, f.rel));
          if (stat !== null) stats[i] = { rel: f.rel, stat };
        } catch { /* a file that cannot be examined right now is simply not seen this time */ }
      });
      for (const candidate of stats) {
        if (candidate === null) continue;
        if (examined >= maxEntries) { truncated = true; break; }
        batch.push(candidate);
        batchDirs.add(rel);
        examined += 1;
        if (batch.length >= batchSize) await flush();
        // Aborted in the middle of this folder: the rest of its files were not looked at, so the folder itself goes back on the cursor.
        if (ctx.signal.aborted) { unfinished.add(rel); break; }
      }
      if (truncated) break;
    }
    await flush();
    if (unfinished.size > 0 && !truncated) return { examined, complete: false, cursor: cursorOf(), truncated };
    return { examined, complete: !truncated, cursor: null, truncated };
  }

  // ---- One file ---------------------------------------------------------------------------------------------------------------

  type Attempt = { status: 'recorded'; record: WatchJournalRecord; retry?: 'locked'; counts: 'captured' | 'newVersions' | 'unchanged' | 'skipped' | 'failed' } | { status: 'retry'; reason: 'unstable' | 'queue-full' | 'changed-while-reading' } | { status: 'vanished' };

  /** Reads, hashes, double-checks and sends ONE file. Never writes to the source. */
  async function captureOne(folder: CaptureFolderRef, rel: string, stat: CaptureStat, row: WatchJournalRecord | undefined): Promise<Attempt> {
    if (stat.kind === 'link') return { status: 'recorded', record: skip(rel, stat, 'link'), counts: 'skipped' };
    if (stat.kind !== 'file') return { status: 'recorded', record: skip(rel, stat, 'not-file'), counts: 'skipped' };
    if (stat.size > folder.settings.maxFileBytes) return { status: 'recorded', record: skip(rel, stat, 'size-limit'), counts: 'skipped' };
    if (stat.size === 0) return { status: 'recorded', record: skip(rel, stat, 'empty'), counts: 'skipped' };
    const abs = absOf(folder, rel);
    let kind: 'note' | 'file' = 'file';
    let text: string | undefined;
    let hash = '';
    let size = 0;
    try {
      if (isNoteName(rel) && stat.size <= NOTE_MAX_BYTES) {
        const bytes = await fs.readFile(abs, NOTE_MAX_BYTES);
        if (bytes !== null) {
          const decoded = decodeUtf8(bytes);
          if (decoded !== null) {
            if (decoded.trim() === '') return { status: 'recorded', record: skip(rel, stat, 'empty', sha256(bytes)), counts: 'skipped' };
            kind = 'note'; text = decoded; hash = sha256(bytes); size = bytes.length;
          }
        }
      }
      if (kind === 'file') { const hashed = await fs.hashFile(abs); hash = hashed.sha256; size = hashed.size; }
    } catch (error) {
      const code = error instanceof CaptureReadError ? error.code : 'unreadable';
      if (code === 'missing') return { status: 'vanished' };
      if (code === 'locked') return { status: 'recorded', record: record(rel, stat, 'failed', { reason: 'locked' }), retry: 'locked', counts: 'failed' };
      return { status: 'recorded', record: record(rel, stat, 'failed', { reason: 'unreadable' }), counts: 'failed' };
    }
    // The file must be exactly what it was before it was read (size and mtime): a writer still at work, or a replaced file, is looked at again later.
    let after: CaptureStat | null = null;
    try { after = await fs.lstat(abs); } catch { after = null; }
    if (after === null) return { status: 'vanished' };
    if (after.kind !== 'file' || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || size !== stat.size) return { status: 'retry', reason: 'unstable' };

    if (hasContent(row) && row.contentHash === hash) {
      const keep = row.outcome === 'captured' || row.outcome === 'new-version' ? row.outcome : 'unchanged';
      return { status: 'recorded', record: record(rel, stat, keep, { contentHash: hash, capturedKey: null }), counts: 'unchanged' };
    }
    const previousHash = hasContent(row) ? row.contentHash : null;
    const title = kind === 'note' ? rel.slice(rel.lastIndexOf('/') + 1).replace(/\.md$/i, '').slice(0, 300) : undefined;
    let result: WatchCaptureResult;
    try {
      result = await guard(() => port.capture({
        folderId: folder.id, relPath: rel, absPath: abs, kind, contentHash: hash, previousHash, ...(text === undefined ? {} : { text }), ...(title === undefined || title === '' ? {} : { title }), maxFileBytes: folder.settings.maxFileBytes,
      }));
    } catch (error) {
      if (error instanceof CapturePortError) {
        if (error.code === 'too-large') return { status: 'recorded', record: skip(rel, stat, 'size-limit'), counts: 'skipped' };
        if (error.code === 'file-unreadable') return { status: 'recorded', record: record(rel, stat, 'failed', { reason: 'unreadable' }), counts: 'failed' };
        if (error.code === 'changed-while-reading') return { status: 'retry', reason: 'changed-while-reading' };
        if (error.code === 'queue-full') return { status: 'retry', reason: 'queue-full' };
        return { status: 'recorded', record: record(rel, stat, 'failed', { reason: 'agent-refused' }), counts: 'failed' };
      }
      throw error;
    }
    const version = row !== undefined && WAS_CAPTURED.has(row.outcome) && hasContent(row);
    return { status: 'recorded', record: record(rel, stat, version ? 'new-version' : 'captured', { contentHash: hash, capturedKey: result.key }), counts: version ? 'newVersions' : 'captured' };
  }

  function tally(summary: ScanSummary, attempt: Attempt): WatchJournalRecord | null {
    if (attempt.status === 'vanished') return null;
    if (attempt.status === 'retry') { summary.retry += 1; return null; }
    summary[attempt.counts] += 1;
    if (attempt.retry !== undefined) summary.retry += 1;
    return attempt.record;
  }

  // ---- Scans ------------------------------------------------------------------------------------------------------------------

  const sameStat = (row: WatchJournalRecord, stat: CaptureStat): boolean => row.size === stat.size && row.mtimeMs === stat.mtimeMs;

  /** Records the files that are already there as `baseline` (never captured, never read); a file the journal already knows is left alone. */
  async function baseline(folder: CaptureFolderRef, ctx: RunContext, resume?: ScanCursor | null): Promise<ScanSummary> {
    const summary = emptySummary();
    const walked = await walk(folder, ctx, async (batch) => {
      const known = new Set((await guard(() => port.lookup(folder.id, batch.map((c) => c.rel)))).map((r) => r.path));
      const records: WatchJournalRecord[] = [];
      for (const c of batch) {
        if (known.has(c.rel)) continue;
        if (c.stat.kind === 'link') { records.push(skip(c.rel, c.stat, 'link')); summary.skipped += 1; } else if (c.stat.kind !== 'file') { records.push(skip(c.rel, c.stat, 'not-file')); summary.skipped += 1; } else { records.push(record(c.rel, c.stat, 'baseline')); summary.baseline += 1; }
      }
      await recordAll(folder.id, records);
      summary.examined += batch.length;
      ctx.onProgress?.(summary.examined, null);
    }, resume);
    summary.complete = walked.complete;
    summary.cursor = walked.cursor;
    return summary;
  }

  /**
   * Compares the disk with the journal. New files, and files whose size or mtime changed AND whose content hash changed, are captured; a journaled file that is no longer there
   * is recorded `gone` (only that: nothing is captured or deleted). `gone` is not marked when the folder cannot be read or the walk saw no file at all (an unplugged drive looks empty).
   */
  async function reconcile(folder: CaptureFolderRef, ctx: RunContext, resume?: ScanCursor | null): Promise<ScanSummary> {
    const summary = emptySummary();
    const limit = folder.settings.maxFileBytes;
    const walked = await walk(folder, ctx, async (batch) => {
      const rows = new Map((await guard(() => port.lookup(folder.id, batch.map((c) => c.rel)))).map((r) => [r.path, r] as const));
      const records: WatchJournalRecord[] = [];
      const work: Array<{ c: Candidate; row: WatchJournalRecord | undefined }> = [];
      for (const c of batch) {
        const row = rows.get(c.rel);
        if (row !== undefined && sameStat(row, c.stat)) {
          // Nothing moved. A size-limit skip is looked at again only when the limit was raised; a failed or interrupted file is always tried again.
          const raised = row.outcome === 'skipped' && row.reason === 'size-limit' && c.stat.size <= limit;
          if (row.outcome !== 'failed' && !raised) continue;
        }
        work.push({ c, row });
      }
      await mapLimit(work, concurrency, async ({ c, row }) => {
        if (ctx.signal.aborted) return;
        const attempt = await captureOne(folder, c.rel, c.stat, row);
        const entry = tally(summary, attempt);
        if (entry !== null) records.push(entry);
      });
      await recordAll(folder.id, records);
      summary.examined += batch.length;
      ctx.onProgress?.(summary.examined, null);
    }, resume);
    summary.complete = walked.complete;
    summary.cursor = walked.cursor;
    // A walk that saw no file at all is not evidence that everything was deleted (an unplugged drive, a revoked permission): the journal is left alone.
    if (walked.complete && summary.examined > 0) summary.gone = await markGone(folder, ctx);
    return summary;
  }

  /** Walks the journal in path order and records `gone` for entries whose file no longer exists (`lstat` says missing). */
  async function markGone(folder: CaptureFolderRef, ctx: RunContext): Promise<number> {
    let after: string | null = null;
    let gone = 0;
    for (;;) {
      if (ctx.signal.aborted) return gone;
      const page = await guard(() => port.page(folder.id, after, PAGE));
      const missing: WatchJournalRecord[] = [];
      await mapLimit(page.entries.filter((e) => e.outcome !== 'gone'), 8, async (entry) => {
        let stat: CaptureStat | null = { size: 0, mtimeMs: 0, kind: 'file' };
        try { stat = await fs.lstat(absOf(folder, entry.path)); } catch { return; /* cannot tell: leave it */ }
        if (stat === null) missing.push({ ...entry, outcome: 'gone', reason: null, capturedKey: null });
      });
      await recordAll(folder.id, missing);
      gone += missing.length;
      if (page.next === null) return gone;
      after = page.next;
      await yieldNow();
    }
  }

  // ---- One live change ---------------------------------------------------------------------------------------------------------

  /** A change the watcher reported and that has settled: capture it, or journal that the file is gone. */
  async function processPath(folder: CaptureFolderRef, rel: string): Promise<PathOutcome> {
    const filter = createCaptureFilter(folder.settings);
    if (filter.excluded(rel)) return { kind: 'ignored' };
    const stat = await fs.lstat(absOf(folder, rel)).catch(() => null);
    const row = (await guard(() => port.lookup(folder.id, [rel])))[0];
    if (stat === null) {
      if (row === undefined || row.outcome === 'gone') return { kind: 'ignored' };
      await guard(() => port.record(folder.id, [{ ...row, outcome: 'gone', reason: null, capturedKey: null }]));
      return { kind: 'gone' };
    }
    if (stat.kind === 'dir' || !filter.included(rel)) return { kind: 'ignored' };
    if (row !== undefined && sameStat(row, stat) && row.outcome !== 'failed' && !(row.outcome === 'skipped' && row.reason === 'size-limit' && stat.size <= folder.settings.maxFileBytes)) return { kind: 'done' };
    const attempt = await captureOne(folder, rel, stat, row);
    if (attempt.status === 'vanished') return { kind: 'ignored' };
    if (attempt.status === 'retry') return { kind: 'retry', reason: attempt.reason };
    await guard(() => port.record(folder.id, [attempt.record]));
    return attempt.retry === undefined ? { kind: 'done' } : { kind: 'retry', reason: attempt.retry };
  }

  // ---- Existing files: preview and explicit import ---------------------------------------------------------------------

  /** Files that exist now and were never captured: no journal row, a `baseline` row (there when capture was turned on), or a size-limit skip. */
  const unimported = (row: WatchJournalRecord | undefined): boolean => row === undefined || row.outcome === 'baseline' || (row.outcome === 'skipped' && row.reason === 'size-limit');

  /** Counts what `importExisting` would send (after the include, exclude and size filters). Reads no file, sends nothing, changes no journal row. */
  async function previewExisting(folder: CaptureFolderRef, ctx: RunContext): Promise<ExistingCounts> {
    const counts: ExistingCounts = { files: 0, bytes: 0, noteFiles: 0, skippedTooLarge: 0, skippedOther: 0, samples: [], truncated: false };
    const limit = folder.settings.maxFileBytes;
    const walked = await walk(folder, ctx, async (batch) => {
      const rows = new Map((await guard(() => port.lookup(folder.id, batch.map((c) => c.rel)))).map((r) => [r.path, r] as const));
      for (const c of batch) {
        if (!unimported(rows.get(c.rel))) continue;
        if (c.stat.kind !== 'file' || c.stat.size === 0) { counts.skippedOther += 1; continue; }
        if (c.stat.size > limit) { counts.skippedTooLarge += 1; continue; }
        counts.files += 1;
        counts.bytes += c.stat.size;
        if (isNoteName(c.rel) && c.stat.size <= NOTE_MAX_BYTES) counts.noteFiles += 1;
        if (counts.samples.length < 10) counts.samples.push(c.rel);
      }
    }, null, previewLimit);
    counts.truncated = walked.truncated;
    return counts;
  }

  /** Sends the existing files, but only because the owner confirmed a preview (the caller checks the token). Same read, hash, double-check and send as any capture. */
  async function importExisting(folder: CaptureFolderRef, ctx: RunContext, expectedTotal: number | null): Promise<{ submitted: number; skipped: number; failed: number; retry: number; complete: boolean }> {
    const summary = emptySummary();
    let done = 0;
    const walked = await walk(folder, ctx, async (batch) => {
      const rows = new Map((await guard(() => port.lookup(folder.id, batch.map((c) => c.rel)))).map((r) => [r.path, r] as const));
      const records: WatchJournalRecord[] = [];
      const work = batch.filter((c) => unimported(rows.get(c.rel)));
      await mapLimit(work, concurrency, async (c) => {
        if (ctx.signal.aborted) return;
        const attempt = await captureOne(folder, c.rel, c.stat, rows.get(c.rel));
        const entry = tally(summary, attempt);
        if (entry !== null) records.push(entry);
      });
      await recordAll(folder.id, records);
      done += work.length;
      ctx.onProgress?.(done, expectedTotal);
    });
    return { submitted: summary.captured + summary.newVersions + summary.unchanged, skipped: summary.skipped, failed: summary.failed, retry: summary.retry, complete: walked.complete };
  }

  return { baseline, reconcile, processPath, previewExisting, importExisting, markGone };
}

export type CaptureEngine = ReturnType<typeof createCaptureEngine>;
