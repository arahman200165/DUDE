import { CAPTURE_PATH_MAX, isCaptureSourcePath } from './capture-agent.js';
import type { CaptureBlockReason } from './capture-agent.js';

/**
 * Watched-folder capture, Device Agent side (32-SS3, Milestone 910, PD-184, PD-185, PD-194). Desktop main watches the folders and reads the files (the Agent does no watching and no
 * scanning); the Agent owns the durable parts: it stages a file into its private area, hashes it, queues the capture on the existing capture queue (the same transport and the same
 * drain as the quick window) and keeps the `watch_journal` table of the device store. This table is MAIN-ONLY: it is not part of the renderer's `CAPTURE_METHODS` bridge, and no
 * renderer channel forwards it.
 *
 * Keys. The Agent derives both keys from the device id it already knows, so main never needs it:
 * - `versionKey` = SHA-256 of `watch-version:v1\n<device id>\n<normalized absolute path>`: the same item across edits (PD-194: keyed by device and path);
 * - the idempotency key = SHA-256 of `watch-folder:<device id>:<normalized path>:<previous hash>><content hash>` (PD-184: a watched folder's device, path and content hash). The previous
 *   hash is part of it so a file edited A, then B, then A again is three distinct captures (otherwise the third would be answered as a replay of the first).
 * The normalization is `normalizeWatchPath` below: case-insensitive on Windows, UNC and `\\?\` forms folded, separators and `.` segments cleaned.
 */

export const WATCH_JOURNAL_OUTCOMES = ['baseline', 'captured', 'new-version', 'unchanged', 'skipped', 'failed', 'gone'] as const;
export type WatchJournalOutcome = (typeof WATCH_JOURNAL_OUTCOMES)[number];

/** Closed reasons a file was skipped or failed (never free text): they are shown to the owner as fixed sentences. */
export const WATCH_JOURNAL_REASONS = ['size-limit', 'link', 'not-file', 'unreadable', 'locked', 'unstable', 'too-large-for-note', 'agent-refused', 'queue-full', 'changed-while-reading', 'empty'] as const;
export type WatchJournalReason = (typeof WATCH_JOURNAL_REASONS)[number];

export const WATCH_JOURNAL_BATCH_MAX = 200;
export const WATCH_JOURNAL_PAGE_MAX = 500;
export const WATCH_REL_PATH_MAX = 3800;
export const WATCH_NOTE_MAX_BYTES = 256 * 1024;

export interface WatchJournalRecord {
  /** Folder-relative, posix separators. */
  path: string;
  size: number;
  /** Whole milliseconds. */
  mtimeMs: number;
  contentHash: string | null;
  outcome: WatchJournalOutcome;
  reason: WatchJournalReason | null;
  capturedKey: string | null;
}

export interface WatchCaptureParams {
  folderId: string;
  /** Folder-relative posix path (the journal key and the `source.sourceId` shown on the Hub). */
  relPath: string;
  /** The file's absolute path: the Agent stages a copy of it (files) and derives the version key from it. */
  absPath: string;
  kind: 'note' | 'file';
  /** SHA-256 main computed over the bytes it is capturing. A staged copy that hashes differently is refused `changed-while-reading`. */
  contentHash: string;
  /** The content hash of this file's previous capture on this device, or null for the first. */
  previousHash: string | null;
  /** The note's text (kind `note` only; at most 256 KiB, the bytes `contentHash` covers). */
  text?: string;
  title?: string;
  /** The folder's per-file limit; the Agent refuses a larger file `too-large` before copying a byte. */
  maxFileBytes: number;
}

export interface WatchCaptureResult {
  key: string;
  /** False when this exact capture (same transition) was already queued: nothing was added. */
  created: boolean;
  sha256: string;
  size: number;
  blockedBy: CaptureBlockReason | null;
}

export interface WatchJournalCounts {
  byOutcome: Record<WatchJournalOutcome, number>;
  lastSeenAt: number | null;
  /** The device's Work mode, which labels every capture (PD-193). */
  workDevice: boolean;
}

export interface WatchCaptureAgentMethodMap {
  /** Stages the file (or takes the note text), queues the capture and returns at once; refused with a closed code (`too-large`, `file-unreadable`, `changed-while-reading`, `queue-full`, `invalid`). */
  'watch.capture': { params: WatchCaptureParams; result: WatchCaptureResult };
  /** The journal rows that exist for these paths. */
  'watch.journal.lookup': { params: { folderId: string; paths: string[] }; result: WatchJournalRecord[] };
  /** One page of a folder's journal in path order: `after` is the last path of the previous page (null for the first). */
  'watch.journal.page': { params: { folderId: string; after: string | null; limit: number }; result: { entries: WatchJournalRecord[]; next: string | null } };
  'watch.journal.record': { params: { folderId: string; entries: WatchJournalRecord[] }; result: { recorded: number } };
  /** Forgets one file (`path`) or the whole folder's journal (no `path`): the folder was removed or capture was turned off. Never touches a captured item. */
  'watch.journal.forget': { params: { folderId: string; path?: string }; result: { removed: number } };
  'watch.journal.counts': { params: { folderId: string }; result: WatchJournalCounts };
}
export type WatchCaptureAgentMethod = keyof WatchCaptureAgentMethodMap;

export type WatchParsed<P> = { readonly ok: true; readonly params: P } | { readonly ok: false; readonly message: string };
export type WatchParser<P> = (value: unknown) => WatchParsed<P>;

const bad = (message: string): { ok: false; message: string } => ({ ok: false, message });
const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
function closed(v: unknown, allowed: readonly string[]): Record<string, unknown> | null {
  if (!isPlain(v)) return null;
  for (const key of Object.keys(v)) if (!allowed.includes(key)) return null;
  return v;
}
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const SHA_RE = /^[0-9a-f]{64}$/;
const FOLDER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const isFolderId = (v: unknown): v is string => typeof v === 'string' && FOLDER_ID_RE.test(v);

/** A folder-relative posix path: no leading slash, no drive, no `..` or empty segment, no control character. */
export function isWatchRelPath(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 1 || v.length > WATCH_REL_PATH_MAX) return false;
  if (v.startsWith('/') || v.includes('\\') || /^[A-Za-z]:/.test(v)) return false;
  if (/[\u0000-\u001f]/.test(v)) return false;
  return !v.split('/').some((segment) => segment === '' || segment === '..' || segment === '.');
}

/**
 * The comparison form of an absolute path for a version key. Windows paths (a drive letter or a UNC share) are case-insensitive, so they are lower-cased; `\\?\C:\x` and
 * `\\?\UNC\server\share\x` fold to `c:\x` and `\\server\share\x`; `/` becomes `\`, runs of separators collapse (a UNC prefix keeps its two), `.` segments go and a trailing separator is
 * dropped. A POSIX path is kept as it is (case-sensitive) apart from the separator cleanup. A `..` segment is NOT resolved (callers refuse it before: `isCaptureSourcePath`).
 */
export function normalizeWatchPath(path: string): string {
  let p = path;
  if (/^\\\\\?\\UNC\\/i.test(p)) p = `\\\\${p.slice(8)}`;
  else if (/^\\\\\?\\[A-Za-z]:/.test(p)) p = p.slice(4);
  else if (/^\/\/\?\/[A-Za-z]:/.test(p)) p = p.slice(4);
  const windows = /^[A-Za-z]:[\\/]/.test(p) || /^(\\\\|\/\/)[^\\/]/.test(p) || /^[A-Za-z]:$/.test(p);
  if (!windows) {
    const parts = p.split('/').filter((s) => s !== '' && s !== '.');
    return `/${parts.join('/')}`;
  }
  const unc = /^(\\\\|\/\/)/.test(p);
  const parts = p.replace(/\//g, '\\').split('\\').filter((s) => s !== '' && s !== '.');
  const joined = parts.join('\\').toLowerCase();
  return unc ? `\\\\${joined}` : /^[a-z]:$/.test(joined) ? `${joined}\\` : joined;
}

function parseRecord(value: unknown): WatchJournalRecord | null {
  const o = closed(value, ['path', 'size', 'mtimeMs', 'contentHash', 'outcome', 'reason', 'capturedKey']);
  if (o === null || !isWatchRelPath(o['path']) || !isInt(o['size'], 0, Number.MAX_SAFE_INTEGER) || typeof o['mtimeMs'] !== 'number' || !Number.isFinite(o['mtimeMs'])) return null;
  if (o['contentHash'] !== null && !(typeof o['contentHash'] === 'string' && SHA_RE.test(o['contentHash']))) return null;
  if (typeof o['outcome'] !== 'string' || !(WATCH_JOURNAL_OUTCOMES as readonly string[]).includes(o['outcome'])) return null;
  if (o['reason'] !== null && !(typeof o['reason'] === 'string' && (WATCH_JOURNAL_REASONS as readonly string[]).includes(o['reason']))) return null;
  if (o['capturedKey'] !== null && !(typeof o['capturedKey'] === 'string' && (o['capturedKey'].length >= 8 && o['capturedKey'].length <= 128))) return null;
  return {
    path: o['path'], size: o['size'], mtimeMs: Math.trunc(o['mtimeMs']), contentHash: o['contentHash'] as string | null, outcome: o['outcome'] as WatchJournalOutcome,
    reason: o['reason'] as WatchJournalReason | null, capturedKey: o['capturedKey'] as string | null,
  };
}

const parseCapture: WatchParser<WatchCaptureParams> = (v) => {
  const o = closed(v, ['folderId', 'relPath', 'absPath', 'kind', 'contentHash', 'previousHash', 'text', 'title', 'maxFileBytes']);
  if (o === null) return bad('Expected a watch capture.');
  if (!isFolderId(o['folderId'])) return bad('folderId is not valid.');
  if (!isWatchRelPath(o['relPath'])) return bad('relPath is not valid.');
  if (!isCaptureSourcePath(o['absPath']) || o['absPath'].length > CAPTURE_PATH_MAX) return bad('absPath must be an absolute local path.');
  if (o['kind'] !== 'note' && o['kind'] !== 'file') return bad('kind must be note or file.');
  if (typeof o['contentHash'] !== 'string' || !SHA_RE.test(o['contentHash'])) return bad('contentHash must be a SHA-256.');
  if (o['previousHash'] !== null && !(typeof o['previousHash'] === 'string' && SHA_RE.test(o['previousHash']))) return bad('previousHash must be a SHA-256 or null.');
  if (!isInt(o['maxFileBytes'], 1, 16 * 1024 * 1024 * 1024)) return bad('maxFileBytes is not valid.');
  const params: WatchCaptureParams = {
    folderId: o['folderId'], relPath: o['relPath'], absPath: o['absPath'], kind: o['kind'], contentHash: o['contentHash'], previousHash: o['previousHash'] as string | null, maxFileBytes: o['maxFileBytes'],
  };
  if (o['text'] !== undefined) {
    if (typeof o['text'] !== 'string' || o['text'].length > WATCH_NOTE_MAX_BYTES) return bad('text must be at most 256 KiB.');
    params.text = o['text'];
  }
  if (o['title'] !== undefined) {
    if (typeof o['title'] !== 'string' || o['title'].length > 300) return bad('title is too long.');
    params.title = o['title'];
  }
  if (params.kind === 'note' && params.text === undefined) return bad('A note needs its text.');
  if (params.kind === 'file' && params.text !== undefined) return bad('A file has no text.');
  return { ok: true, params };
};

export const WATCH_CAPTURE_METHODS = {
  'watch.capture': { parse: parseCapture },
  'watch.journal.lookup': {
    parse: ((v) => {
      const o = closed(v, ['folderId', 'paths']);
      if (o === null || !isFolderId(o['folderId']) || !Array.isArray(o['paths']) || o['paths'].length > WATCH_JOURNAL_BATCH_MAX || !o['paths'].every(isWatchRelPath)) return bad('Expected { folderId, paths (at most 200) }.');
      return { ok: true, params: { folderId: o['folderId'], paths: [...(o['paths'] as string[])] } };
    }) satisfies WatchParser<{ folderId: string; paths: string[] }>,
  },
  'watch.journal.page': {
    parse: ((v) => {
      const o = closed(v, ['folderId', 'after', 'limit']);
      if (o === null || !isFolderId(o['folderId']) || !isInt(o['limit'], 1, WATCH_JOURNAL_PAGE_MAX)) return bad('Expected { folderId, after, limit (1 to 500) }.');
      if (o['after'] !== null && !isWatchRelPath(o['after'])) return bad('after is not valid.');
      return { ok: true, params: { folderId: o['folderId'], after: o['after'] as string | null, limit: o['limit'] } };
    }) satisfies WatchParser<{ folderId: string; after: string | null; limit: number }>,
  },
  'watch.journal.record': {
    parse: ((v) => {
      const o = closed(v, ['folderId', 'entries']);
      if (o === null || !isFolderId(o['folderId']) || !Array.isArray(o['entries']) || o['entries'].length > WATCH_JOURNAL_BATCH_MAX) return bad('Expected { folderId, entries (at most 200) }.');
      const entries: WatchJournalRecord[] = [];
      for (const item of o['entries']) {
        const record = parseRecord(item);
        if (record === null) return bad('A journal entry is not valid.');
        entries.push(record);
      }
      return { ok: true, params: { folderId: o['folderId'], entries } };
    }) satisfies WatchParser<{ folderId: string; entries: WatchJournalRecord[] }>,
  },
  'watch.journal.forget': {
    parse: ((v) => {
      const o = closed(v, ['folderId', 'path']);
      if (o === null || !isFolderId(o['folderId']) || (o['path'] !== undefined && !isWatchRelPath(o['path']))) return bad('Expected { folderId, path? }.');
      return { ok: true, params: { folderId: o['folderId'], ...(o['path'] === undefined ? {} : { path: o['path'] as string }) } };
    }) satisfies WatchParser<{ folderId: string; path?: string }>,
  },
  'watch.journal.counts': {
    parse: ((v) => {
      const o = closed(v, ['folderId']);
      return o !== null && isFolderId(o['folderId']) ? { ok: true, params: { folderId: o['folderId'] } } : bad('Expected { folderId }.');
    }) satisfies WatchParser<{ folderId: string }>,
  },
} as const satisfies { readonly [M in WatchCaptureAgentMethod]: { readonly parse: WatchParser<WatchCaptureAgentMethodMap[M]['params']> } };

export const WATCH_CAPTURE_AGENT_METHODS = Object.keys(WATCH_CAPTURE_METHODS) as WatchCaptureAgentMethod[];

export function isWatchCaptureAgentMethod(value: unknown): value is WatchCaptureAgentMethod {
  return typeof value === 'string' && (WATCH_CAPTURE_AGENT_METHODS as readonly string[]).includes(value);
}

