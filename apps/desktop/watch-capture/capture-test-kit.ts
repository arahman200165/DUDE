import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { WatchCaptureParams, WatchJournalCounts, WatchJournalOutcome, WatchJournalRecord } from '@dude-devtools/contracts';
import { WATCH_JOURNAL_OUTCOMES } from '@dude-devtools/contracts';
import { CapturePortError } from './capture-engine';
import type { CapturePort } from './capture-engine';
import { CaptureReadError } from './capture-fs';
import type { CaptureEntryKind, CaptureFs } from './capture-fs';

/** In-memory read-only file system and in-memory Agent port for the capture specs (no Electron, no disk, so a 5,000 file tree runs in milliseconds). */

interface MemFile { size: number; mtimeMs: number; kind: CaptureEntryKind; bytes?: Buffer }

export function createMemFs(root: string) {
  const files = new Map<string, MemFile>();
  const dirs = new Map<string, Map<string, CaptureEntryKind>>();
  const stats = { readFile: 0, hashFile: 0, readdir: 0, lstat: 0, hashed: [] as string[], activeHash: 0, maxActiveHash: 0 };
  const hooks: { afterHash?: (abs: string) => void; failRead?: (abs: string) => 'locked' | 'unreadable' | null; rootDown?: boolean } = {};
  const abs = (rel: string): string => join(root, ...rel.split('/'));
  const ensureDir = (dir: string): void => {
    if (dirs.has(dir)) return;
    dirs.set(dir, new Map());
    if (dir !== root) { ensureDir(dirname(dir)); dirs.get(dirname(dir))?.set(basename(dir), 'dir'); }
  };
  ensureDir(root);
  const api = {
    root, stats, hooks,
    add(rel: string, options: { text?: string; size?: number; mtimeMs?: number; kind?: CaptureEntryKind } = {}): void {
      const path = abs(rel);
      ensureDir(dirname(path));
      const bytes = options.text === undefined ? undefined : Buffer.from(options.text, 'utf8');
      const kind = options.kind ?? 'file';
      dirs.get(dirname(path))?.set(basename(path), kind);
      files.set(path, { size: options.size ?? bytes?.length ?? 10, mtimeMs: options.mtimeMs ?? 1_000, kind, ...(bytes ? { bytes } : {}) });
    },
    remove(rel: string): void { const path = abs(rel); files.delete(path); dirs.get(dirname(path))?.delete(basename(path)); },
    edit(rel: string, options: { text?: string; size?: number; mtimeMs: number }): void {
      const path = abs(rel);
      const old = files.get(path);
      if (!old) throw new Error('no such file');
      const bytes = options.text === undefined ? old.bytes : Buffer.from(options.text, 'utf8');
      files.set(path, { ...old, size: options.size ?? bytes?.length ?? old.size, mtimeMs: options.mtimeMs, ...(bytes ? { bytes } : {}) });
    },
    fs: {
      async readdir(dir) {
        stats.readdir += 1;
        if (hooks.rootDown && dir === root) throw new CaptureReadError('missing');
        const entries = dirs.get(dir);
        if (!entries) throw new CaptureReadError('missing');
        return [...entries].map(([name, kind]) => ({ name, kind }));
      },
      async lstat(path) {
        stats.lstat += 1;
        const file = files.get(path);
        if (file) return { size: file.size, mtimeMs: file.mtimeMs, kind: file.kind };
        return dirs.has(path) ? { size: 0, mtimeMs: 0, kind: 'dir' as const } : null;
      },
      async readFile(path, maxBytes) {
        stats.readFile += 1;
        const fail = hooks.failRead?.(path);
        if (fail) throw new CaptureReadError(fail);
        const file = files.get(path);
        if (!file) throw new CaptureReadError('missing');
        if (file.size > maxBytes) return null;
        hooks.afterHash?.(path);
        return file.bytes ?? Buffer.alloc(file.size, 1);
      },
      async hashFile(path) {
        stats.hashFile += 1;
        stats.hashed.push(path);
        const fail = hooks.failRead?.(path);
        if (fail) throw new CaptureReadError(fail);
        const file = files.get(path);
        if (!file) throw new CaptureReadError('missing');
        stats.activeHash += 1;
        stats.maxActiveHash = Math.max(stats.maxActiveHash, stats.activeHash);
        await new Promise<void>((resolve) => setImmediate(resolve));
        stats.activeHash -= 1;
        hooks.afterHash?.(path);
        return { sha256: createHash('sha256').update(file.bytes ?? `${path}:${file.mtimeMs}:${file.size}`).digest('hex'), size: file.size };
      },
    } satisfies CaptureFs,
  };
  return api;
}
export type MemFs = ReturnType<typeof createMemFs>;

export function createFakePort() {
  const journal = new Map<string, WatchJournalRecord>();
  const captures: WatchCaptureParams[] = [];
  const calls = { lookup: [] as number[], record: [] as number[], page: 0 };
  const behaviour: { captureError?: string; down?: boolean } = {};
  const k = (folderId: string, path: string): string => `${folderId}\u0000${path}`;
  const port: CapturePort = {
    async lookup(folderId, paths) {
      if (behaviour.down) throw new CapturePortError('unavailable');
      calls.lookup.push(paths.length);
      return paths.map((p) => journal.get(k(folderId, p))).filter((r): r is WatchJournalRecord => r !== undefined).map((r) => ({ ...r }));
    },
    async page(folderId, after, limit) {
      if (behaviour.down) throw new CapturePortError('unavailable');
      calls.page += 1;
      const rows = [...journal].filter(([key]) => key.startsWith(`${folderId}\u0000`)).map(([, r]) => r).sort((a, b) => (a.path < b.path ? -1 : 1)).filter((r) => after === null || r.path > after);
      const entries = rows.slice(0, limit).map((r) => ({ ...r }));
      return { entries, next: rows.length > limit ? (entries.at(-1)?.path ?? null) : null };
    },
    async record(folderId, entries) {
      if (behaviour.down) throw new CapturePortError('unavailable');
      calls.record.push(entries.length);
      for (const e of entries) journal.set(k(folderId, e.path), { ...e });
    },
    async forget(folderId, path) {
      let n = 0;
      for (const key of [...journal.keys()]) if (key.startsWith(`${folderId}\u0000`) && (path === undefined || key === k(folderId, path))) { journal.delete(key); n += 1; }
      return n;
    },
    async counts(folderId) {
      const byOutcome = Object.fromEntries(WATCH_JOURNAL_OUTCOMES.map((o) => [o, 0])) as Record<WatchJournalOutcome, number>;
      for (const [key, r] of journal) if (key.startsWith(`${folderId}\u0000`)) byOutcome[r.outcome] += 1;
      return { byOutcome, lastSeenAt: null, workDevice: false } satisfies WatchJournalCounts;
    },
    async capture(params) {
      if (behaviour.down) throw new CapturePortError('unavailable');
      if (behaviour.captureError) throw new CapturePortError(behaviour.captureError);
      captures.push(params);
      return { key: `key-${captures.length}`, created: true, sha256: params.contentHash, size: 0, blockedBy: null };
    },
  };
  return { port, journal, captures, calls, behaviour, row: (folderId: string, path: string): WatchJournalRecord | undefined => journal.get(k(folderId, path)) };
}
export type FakePort = ReturnType<typeof createFakePort>;
