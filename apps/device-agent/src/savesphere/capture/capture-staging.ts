import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream, existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * The capture staging area (32-SS3, Milestone 901, PD-184, PD-188): a copy of every captured file in an app-private folder under the device state directory, made BEFORE the capture is
 * acknowledged, so the original (a watched file, a drop from a folder that is then cleaned up, a download that is moved) can change or disappear and the capture still uploads the
 * bytes the owner captured. Nothing later ever refers to the original path: the queue row keeps only the staged copy's path, and the original path appears in no row, no log
 * line and no error message.
 *
 * Layout: `<dir>/capture-staging/<idempotency key>/f<ordinal>.dat`. The on-disk name is never the original name (the name is kept in the queue row for the Hub, and a hostile name
 * cannot reach the file system). Each copy is written to `f<ordinal>.part`, hashed while it is copied, flushed to disk (`fsync`) and only then renamed into place, so a crash
 * leaves a `.part` the startup sweep removes, never a half-written `.dat` that looks complete.
 */

export const CAPTURE_STAGING_DIR = 'capture-staging';
/** The most bytes of one captured file. A bigger file is refused `too-large` before a byte is copied. */
export const CAPTURE_FILE_MAX_BYTES = 1024 * 1024 * 1024;
/** The most bytes one capture stages in all. */
export const CAPTURE_TOTAL_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export class StagingError extends Error {
  constructor(readonly code: 'file-unreadable' | 'too-large', message: string) { super(message); this.name = 'StagingError'; }
}

export interface StagedFile {
  /** The staged copy (absolute, inside the staging directory). */
  path: string;
  /** The display name the Hub gets: the original file's base name, cleaned. */
  name: string;
  mime: string;
  size: number;
  sha256: string;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', html: 'text/html', htm: 'text/html', css: 'text/css', csv: 'text/csv', json: 'application/json', xml: 'application/xml',
  pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar', '7z': 'application/x-7z-compressed',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  epub: 'application/epub+zip',
};

/** The media type for a file name (by extension; unknown is `application/octet-stream`). */
export function mimeForName(name: string): string {
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase();
  return (ext !== undefined && MIME_BY_EXTENSION[ext]) || 'application/octet-stream';
}

/** The base name of a source path, with control characters removed and at most 255 characters; a path with no usable name becomes `file`. */
export function captureFileName(sourcePath: string): string {
  const base = sourcePath.split(/[\\/]/).filter((part) => part.length > 0).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (cleaned.length > 255 ? cleaned.slice(0, 255) : cleaned) || 'file';
}

export const stagingRoot = (dir: string): string => path.join(dir, CAPTURE_STAGING_DIR);
export const stagingDirFor = (dir: string, key: string): string => path.join(stagingRoot(dir), key);

/** True when `candidate` is strictly inside the staging root: the only paths the runner ever deletes. */
export function isInsideStaging(dir: string, candidate: string): boolean {
  const root = path.resolve(stagingRoot(dir));
  const resolved = path.resolve(candidate);
  return resolved !== root && resolved.startsWith(root + path.sep);
}

/**
 * Copies one source file into `<staging>/<key>/f<ordinal>.dat`. Refuses (`file-unreadable`) anything that is not a regular file (a folder, a device, a missing or locked file), and
 * (`too-large`) a file over the per-file cap (`fileMax`, 1 GiB unless a watched folder's own limit says otherwise, Milestone 910). The size is whatever was actually copied; a file that grew while it was read is staged as read.
 */
export async function stageFile(dir: string, key: string, ordinal: number, sourcePath: string, budgetLeft: number, fileMax: number = CAPTURE_FILE_MAX_BYTES): Promise<StagedFile> {
  const name = captureFileName(sourcePath);
  let info;
  try { info = await stat(sourcePath); } catch { throw new StagingError('file-unreadable', 'A file could not be read.'); }
  if (!info.isFile()) throw new StagingError('file-unreadable', 'Only files can be captured (not folders).');
  if (info.size > fileMax || info.size > budgetLeft) throw new StagingError('too-large', 'A file is too large to capture.');

  const target = stagingDirFor(dir, key);
  await mkdir(target, { recursive: true });
  const finalPath = path.join(target, `f${ordinal}.dat`);
  const partPath = path.join(target, `f${ordinal}.part`);
  const hash = createHash('sha256');
  let size = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const input = createReadStream(sourcePath, { highWaterMark: 1024 * 1024 });
      const output = createWriteStream(partPath, { flags: 'wx', mode: 0o600 });
      input.on('data', (chunk) => {
        size += (chunk as Buffer).length;
        if (size > fileMax || size > budgetLeft) { input.destroy(new StagingError('too-large', 'A file is too large to capture.')); return; }
        hash.update(chunk as Buffer);
      });
      input.on('error', (error) => { output.destroy(); reject(error); });
      output.on('error', reject);
      output.on('finish', () => resolve());
      input.pipe(output);
    });
    // Durable before it is acknowledged: flush the data to the disk, then rename into place.
    const handle = await open(partPath, constants.O_RDWR);
    try { await handle.sync(); } finally { await handle.close(); }
    await rename(partPath, finalPath);
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => undefined);
    if (error instanceof StagingError) throw error;
    throw new StagingError('file-unreadable', 'A file could not be copied.');
  }
  return { path: finalPath, name, mime: mimeForName(name), size, sha256: hash.digest('hex') };
}

/** Removes the staged files of one capture, and the capture's staging folder when it is then empty. Only paths inside the staging root are touched; a vanished file is fine. */
export async function removeStaged(dir: string, paths: readonly string[]): Promise<void> {
  const folders = new Set<string>();
  for (const p of paths) {
    if (!isInsideStaging(dir, p)) continue;
    await rm(p, { force: true }).catch(() => undefined);
    folders.add(path.dirname(p));
  }
  for (const folder of folders) {
    if (!isInsideStaging(dir, folder)) continue;
    try { if (readdirSync(folder).length === 0) await rm(folder, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}

/** Removes one capture's whole staging folder (a refused submit, a discard). */
export async function removeStagingFolder(dir: string, key: string): Promise<void> {
  const folder = stagingDirFor(dir, key);
  if (!isInsideStaging(dir, folder)) return;
  await rm(folder, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * The startup sweep: removes every staging folder whose name is not a queued capture (an orphan from a crash between staging and the queue write, or from a discard that died), and
 * every `.part` left by an interrupted copy. `inFlight` names the submits still staging right now. Returns how many folders it removed.
 */
export async function sweepStaging(dir: string, knownKeys: ReadonlySet<string>, inFlight: ReadonlySet<string> = new Set()): Promise<number> {
  const root = stagingRoot(dir);
  if (!existsSync(root)) return 0;
  let removed = 0;
  let names: string[];
  try { names = readdirSync(root); } catch { return 0; }
  for (const name of names) {
    const folder = path.join(root, name);
    let isDirectory = false;
    try { isDirectory = statSync(folder).isDirectory(); } catch { continue; }
    if (!isDirectory) { await rm(folder, { force: true }).catch(() => undefined); continue; }
    if (inFlight.has(name)) continue;
    if (!knownKeys.has(name)) { await rm(folder, { recursive: true, force: true }).catch(() => undefined); removed += 1; continue; }
    try {
      for (const file of readdirSync(folder)) if (file.endsWith('.part')) await rm(path.join(folder, file), { force: true }).catch(() => undefined);
    } catch { /* ignore */ }
  }
  return removed;
}

/** Removes everything staged (Clear data and Reset this device). */
export async function wipeStaging(dir: string): Promise<void> {
  await rm(stagingRoot(dir), { recursive: true, force: true }).catch(() => undefined);
}
