import { createWriteStream, promises as nodeFs } from 'node:fs';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { Zip, ZipDeflate } from 'fflate';
import { ConfirmationStore, digestOf } from '../mutation-core';
import type { StoredPlanBase } from '../mutation-core';
import type { CaptureFs } from '../watch-capture/capture-fs';

/**
 * Folder import, the main-process half (32-SS3, Milestone 913; PD-197 step 1, "a desktop folder pick that uploads its files"). Electron-free so it can be specified.
 *
 * READ-ONLY on the source folder: the only verbs used on it are `readdir`, `lstat` and `readFile` of the `CaptureFs` facade (the same read-only facade watched-folder capture uses; `folder-import.spec.ts`
 * asserts that this file names no mutating call). Links are never followed. The archive is written to a temporary `.zip` in the system temp directory (the only file this writes, deleted in a `finally`),
 * handed to the Device Agent, which uploads it with the owner session and stages a `folder-markdown` run; nothing is imported until the owner reviews and commits that run on the Hub's web screen.
 *
 * Two steps (the Destructive-Action Contract, class `remote-write`: it sends the folder's files to the Hub; no file here is touched): `preview` counts and sends nothing and returns a single-use, 60 second,
 * window-bound token; only `start` with that token zips and uploads. Errors carry a closed code and a fixed sentence: no path, file name or file text is ever in a message.
 */

export const FOLDER_IMPORT_SOURCE_KIND = 'folder-markdown';
export const FOLDER_IMPORT_CONSEQUENCE_CLASS = 'remote-write' as const;
export const FOLDER_IMPORT_TOKEN_TTL_MS = 60_000;
export const FOLDER_IMPORT_MAX_FILES = 50_000;
export const FOLDER_IMPORT_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const FOLDER_IMPORT_MAX_TOTAL_BYTES = 2 * 1024 ** 3;
export const FOLDER_IMPORT_MAX_DEPTH = 20;
export const FOLDER_IMPORT_SKIPPED_DIRECTORIES: readonly string[] = ['.git', 'node_modules'];
const SAMPLE_COUNT = 10;
const NOTE_PATTERN = /\.(md|markdown|txt)$/i;

export type FolderImportCode = 'bad-request' | 'forbidden' | 'folder-unreadable' | 'empty' | 'confirmation-required' | 'busy' | 'owner-not-signed-in' | 'owner-session-expired' | 'not-enrolled' | 'hub-refused' | 'hub-unreachable' | 'archive-failed' | 'unavailable';

export class FolderImportError extends Error {
  constructor(readonly code: FolderImportCode, message?: string) { super(message ?? FOLDER_IMPORT_MESSAGES[code]); this.name = 'FolderImportError'; }
}

export const FOLDER_IMPORT_MESSAGES: Readonly<Record<FolderImportCode, string>> = {
  'bad-request': 'That request was not valid.',
  forbidden: 'Pick the folder with the folder picker first.',
  'folder-unreadable': 'The folder could not be read.',
  empty: 'The folder has no files that can be imported.',
  'confirmation-required': 'Review the folder first. The review expired or was already used.',
  busy: 'A folder import is already running.',
  'owner-not-signed-in': 'Sign in as the Hub owner on this desktop first (Settings, Devices).',
  'owner-session-expired': 'The owner session expired. Sign in as the Hub owner again.',
  'not-enrolled': 'This desktop is not connected to a Hub.',
  'hub-refused': 'The Hub did not accept the archive. This Hub may not have a folder importer yet.',
  'hub-unreachable': 'The Hub could not be reached. Nothing was imported.',
  'archive-failed': 'The archive could not be built. Nothing was sent.',
  unavailable: 'Folder import is not available.',
};

export interface FolderImportFile { readonly rel: string; readonly size: number; readonly mtimeMs: number }

export interface FolderImportPreview {
  readonly token: string;
  readonly expiresAt: string;
  readonly folderName: string;
  readonly files: number;
  readonly bytes: number;
  readonly noteFiles: number;
  readonly skippedTooLarge: number;
  readonly skippedOther: number;
  readonly truncated: boolean;
  readonly samples: readonly string[];
  readonly consequence: typeof FOLDER_IMPORT_CONSEQUENCE_CLASS;
}

export interface FolderImportStarted {
  readonly runId: string;
  readonly sourceKind: string;
  readonly state: string;
  readonly files: number;
  readonly bytes: number;
  readonly skipped: number;
}

/** The Agent behind the upload: uploads the finished archive with the owner session and stages the run. */
export interface FolderImportAgent {
  stage(params: { path: string; fileName: string; sourceKind: string }): Promise<{ id: string; sourceKind: string; state: string }>;
}

export interface FolderImportDeps {
  fs: Pick<CaptureFs, 'readdir' | 'lstat' | 'readFile'>;
  agent: FolderImportAgent;
  /** Whether the renderer may read this folder: it was picked in the native dialog this session. */
  isGranted(rootPath: string): boolean;
  tmpDir: string;
  now?: () => number;
  randomId?: () => string;
}

interface ImportPlan extends StoredPlanBase { rootPath: string; folderName: string; list: readonly FolderImportFile[]; bytes: number; skipped: number }

export interface FolderScan { readonly files: readonly FolderImportFile[]; readonly bytes: number; readonly skippedTooLarge: number; readonly skippedOther: number; readonly truncated: boolean }

/** Walks the folder (breadth first, no link followed, depth and count bounded). Read-only. */
export async function scanFolder(fs: Pick<CaptureFs, 'readdir' | 'lstat'>, rootPath: string): Promise<FolderScan> {
  const files: FolderImportFile[] = [];
  let bytes = 0; let skippedTooLarge = 0; let skippedOther = 0; let truncated = false;
  const queue: { dir: string; rel: string; depth: number }[] = [{ dir: rootPath, rel: '', depth: 0 }];
  while (queue.length > 0 && !truncated) {
    const { dir, rel, depth } = queue.shift() as { dir: string; rel: string; depth: number };
    let entries;
    try { entries = (await fs.readdir(dir)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); } catch { if (depth === 0) throw new FolderImportError('folder-unreadable'); skippedOther++; continue; }
    for (const entry of entries) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      const childPath = join(dir, entry.name);
      if (entry.kind === 'dir') {
        if (FOLDER_IMPORT_SKIPPED_DIRECTORIES.includes(entry.name) || depth + 1 > FOLDER_IMPORT_MAX_DEPTH) { skippedOther++; continue; }
        queue.push({ dir: childPath, rel: childRel, depth: depth + 1 });
        continue;
      }
      if (entry.kind !== 'file') { skippedOther++; continue; }
      let stat;
      try { stat = await fs.lstat(childPath); } catch { skippedOther++; continue; }
      if (stat === null || stat.kind !== 'file') { skippedOther++; continue; }
      if (stat.size > FOLDER_IMPORT_MAX_FILE_BYTES) { skippedTooLarge++; continue; }
      if (files.length >= FOLDER_IMPORT_MAX_FILES || bytes + stat.size > FOLDER_IMPORT_MAX_TOTAL_BYTES) { truncated = true; break; }
      files.push({ rel: childRel, size: stat.size, mtimeMs: stat.mtimeMs });
      bytes += stat.size;
    }
  }
  return { files, bytes, skippedTooLarge, skippedOther, truncated };
}

/** Writes the files as a .zip at `target` (created exclusively), one file in memory at a time. A file that changed size since the scan is skipped. Returns the count written and skipped. */
export async function writeZip(fs: Pick<CaptureFs, 'readFile'>, rootPath: string, list: readonly FolderImportFile[], target: string): Promise<{ written: number; skipped: number }> {
  const out = createWriteStream(target, { flags: 'wx' });
  const failed = new Promise<never>((_, reject) => out.once('error', reject));
  failed.catch(() => undefined);
  const queue: Uint8Array[] = [];
  let zipError: Error | null = null;
  const zip = new Zip((error, chunk) => { if (error) zipError = error; else queue.push(chunk); });
  const flush = async (): Promise<void> => {
    if (zipError) throw zipError;
    while (queue.length > 0) {
      const chunk = queue.shift() as Uint8Array;
      if (!out.write(chunk)) await Promise.race([once(out, 'drain'), failed]);
    }
  };
  let written = 0; let skipped = 0;
  try {
    for (const file of list) {
      const data = await fs.readFile(join(rootPath, ...file.rel.split('/')), FOLDER_IMPORT_MAX_FILE_BYTES).catch(() => null);
      if (data === null || data.length !== file.size) { skipped++; continue; }
      const entry = new ZipDeflate(file.rel, { level: 1 });
      // fflate refuses a date outside 1980 to 2099 (an extracted file with a zero mtime); such a file simply gets no stored date.
      if (file.mtimeMs >= Date.UTC(1980, 0, 2) && file.mtimeMs < Date.UTC(2099, 11, 30)) entry.mtime = file.mtimeMs;
      zip.add(entry);
      entry.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), true);
      written++;
      await flush();
    }
    zip.end();
    await flush();
    await Promise.race([new Promise<void>((resolve) => out.end(resolve)), failed]);
  } catch (error) {
    out.destroy();
    throw error;
  }
  return { written, skipped };
}

const agentCode = (error: unknown): FolderImportCode => {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'owner-not-signed-in' || code === 'owner-session-expired' || code === 'not-enrolled') return code;
  if (typeof code === 'string' && (code === 'hub-conflict' || code === 'hub-bad-request' || code === 'hub-forbidden' || code === 'hub-not-found' || code === 'hub-payload-too-large')) return 'hub-refused';
  if (code === 'file-unreadable' || code === 'invalid-params') return 'archive-failed';
  return 'hub-unreachable';
};

export function createFolderImport(deps: FolderImportDeps) {
  const now = deps.now ?? ((): number => Date.now());
  const newId = deps.randomId ?? ((): string => randomUUID());
  const confirmations = new ConfirmationStore<ImportPlan>({ tokenTtlMs: FOLDER_IMPORT_TOKEN_TTL_MS, maxPlans: 4, maxTokens: 4 });
  let running = false;

  /** Step one: scan and count; sends nothing and writes nothing. */
  async function preview(ownerId: number, rootPath: unknown): Promise<FolderImportPreview> {
    if (typeof rootPath !== 'string' || rootPath.length === 0 || rootPath.length > 4096) throw new FolderImportError('bad-request');
    if (!deps.isGranted(rootPath)) throw new FolderImportError('forbidden');
    const scan = await scanFolder(deps.fs, rootPath);
    if (scan.files.length === 0) throw new FolderImportError('empty');
    const planId = `import-folder-${ownerId}`;
    confirmations.deletePlan(planId);
    const folderName = basename(rootPath) || 'folder';
    const nonce = newId();
    confirmations.addPlan({
      id: planId, ownerId, expires: now() + FOLDER_IMPORT_TOKEN_TTL_MS, digest: digestOf({ nonce, rootPath, files: scan.files.length, bytes: scan.bytes }),
      rootPath, folderName, list: scan.files, bytes: scan.bytes, skipped: scan.skippedTooLarge + scan.skippedOther,
    });
    const issued = confirmations.issueToken(ownerId, planId);
    if (!issued.ok) throw new FolderImportError('confirmation-required');
    return {
      token: issued.token, expiresAt: issued.expiresAt, folderName, files: scan.files.length, bytes: scan.bytes, noteFiles: scan.files.filter((file) => NOTE_PATTERN.test(file.rel)).length,
      skippedTooLarge: scan.skippedTooLarge, skippedOther: scan.skippedOther, truncated: scan.truncated, samples: scan.files.slice(0, SAMPLE_COUNT).map((file) => file.rel), consequence: FOLDER_IMPORT_CONSEQUENCE_CLASS,
    };
  }

  /** Step two: needs the single-use token of the same window. Zips, uploads through the Agent, stages the run, and always deletes its own temporary archive. */
  async function start(ownerId: number, token: unknown): Promise<FolderImportStarted> {
    let plan: ImportPlan;
    try { plan = confirmations.consume(ownerId, `import-folder-${ownerId}`, token); } catch { throw new FolderImportError('confirmation-required'); }
    confirmations.deletePlan(plan.id);
    if (running) throw new FolderImportError('busy');
    if (!deps.isGranted(plan.rootPath)) throw new FolderImportError('forbidden');
    running = true;
    const archive = join(deps.tmpDir, `dude-folder-import-${newId()}.zip`);
    try {
      let counts: { written: number; skipped: number };
      try { counts = await writeZip(deps.fs, plan.rootPath, plan.list, archive); } catch { throw new FolderImportError('archive-failed'); }
      if (counts.written === 0) throw new FolderImportError('empty');
      let run;
      try { run = await deps.agent.stage({ path: archive, fileName: `${plan.folderName}.zip`.slice(0, 255), sourceKind: FOLDER_IMPORT_SOURCE_KIND }); } catch (error) { throw new FolderImportError(agentCode(error)); }
      return { runId: run.id, sourceKind: run.sourceKind, state: run.state, files: counts.written, bytes: plan.bytes, skipped: plan.skipped + counts.skipped };
    } finally {
      running = false;
      await nodeFs.rm(archive, { force: true }).catch(() => undefined);
    }
  }

  return { preview, start, get pendingPlans(): number { return confirmations.planCount; } };
}
