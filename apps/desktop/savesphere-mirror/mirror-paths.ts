import { MIRROR_STATE_DIR, sanitizeSegment } from '@dude-devtools/savesphere';

/**
 * Path rules of the Markdown mirror (32-SS3, Milestone 919 part B, PD-195). Pure: no file system, no Electron. Every path the engine touches is a relative, `/`-separated path under the granted
 * folder that passed `validateMirrorRelPath` here, and is then turned into an absolute path only by `resolveInRoot` (`fs-paths.ts`) plus a link check of every directory on the way
 * (`mirror-engine.ts`). The layout of `@dude-devtools/savesphere` already sanitizes names; this is the second, independent line: it rejects what the layout can never produce, so a bug or a hostile
 * payload cannot reach the disk.
 */

export const MIRROR_TEMP_DIR = `${MIRROR_STATE_DIR}/tmp`;
/** Windows' classic limit is 260; the engine keeps a margin for the longest conflict suffix. */
export const MIRROR_ABSOLUTE_PATH_MAX = 248;

const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/i;
const FORBIDDEN_CHAR = /[<>:"\\|?*\u0000-\u001f\u007f-\u009f]/;

export type MirrorPathRefusal = 'empty' | 'absolute' | 'drive' | 'unc' | 'backslash' | 'segment' | 'dot-segment' | 'forbidden-char' | 'reserved-name' | 'trailing-dot-or-space' | 'too-long' | 'state-dir';

/** Why a relative path must not be used under the granted folder, or null when it is safe. `allowStateDir` is for the engine's own temp directory only. */
export function mirrorPathRefusal(rel: unknown, options: { allowStateDir?: boolean } = {}): MirrorPathRefusal | null {
  if (typeof rel !== 'string' || rel.length === 0) return 'empty';
  if (rel.length > 1024) return 'too-long';
  if (rel.startsWith('/')) return 'absolute';
  if (rel.includes('\\')) return 'backslash';
  if (/^[A-Za-z]:/.test(rel)) return 'drive';
  if (rel.startsWith('//')) return 'unc';
  const segments = rel.split('/');
  for (const segment of segments) {
    if (segment === '') return 'segment';
    if (segment === '.' || segment === '..') return 'dot-segment';
    if (FORBIDDEN_CHAR.test(segment)) return 'forbidden-char';
    if (/[. ]$/.test(segment)) return 'trailing-dot-or-space';
    if (DEVICE_NAME.test(segment.split('.')[0]!.trimEnd())) return 'reserved-name';
    if (new TextEncoder().encode(segment).length > 255) return 'too-long';
  }
  if (!options.allowStateDir && segments[0]!.toLowerCase() === MIRROR_STATE_DIR) return 'state-dir';
  return null;
}

export const isSafeMirrorRelPath = (rel: unknown, options: { allowStateDir?: boolean } = {}): rel is string => mirrorPathRefusal(rel, options) === null;

/** The parent folders of a relative path, shallowest first (`a/b/c.md` gives `a`, `a/b`). */
export function mirrorParents(rel: string): string[] {
  const parts = rel.split('/');
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
  return out;
}

/** The text a conflict copy puts before the extension: `<title> [id] (conflict <device> <time>).md`. The device label is shortened and sanitized so the whole name stays inside the layout's reserve. */
export function conflictFileName(path: string, deviceLabel: string, at: Date, attempt = 1): string {
  const slash = path.lastIndexOf('/');
  const dir = slash < 0 ? '' : path.slice(0, slash + 1);
  const file = slash < 0 ? path : path.slice(slash + 1);
  const dot = file.toLowerCase().endsWith('.md') ? file.length - 3 : file.length;
  const stem = file.slice(0, dot);
  const ext = file.slice(dot);
  const device = sanitizeSegment(deviceLabel, 20).replace(/[()\[\]]/g, '_');
  const pad = (n: number): string => String(n).padStart(2, '0');
  const time = `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())} ${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}`;
  return `${dir}${stem} (conflict ${device} ${time}${attempt > 1 ? ` ${attempt}` : ''})${ext}`;
}

const sepOf = (path: string): string => (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\') ? '\\' : '/');
/** The comparison key of a folder path: separators folded, no trailing separator, lower-cased on Windows-style paths (they are case-insensitive). */
export function mirrorRootKey(path: string): string {
  const windows = sepOf(path) === '\\';
  let value = windows ? path.replace(/\//g, '\\') : path;
  const sep = windows ? '\\' : '/';
  while (value.length > 1 && value.endsWith(sep) && !/^[A-Za-z]:\\$/.test(value)) value = value.slice(0, -1);
  return windows ? value.toLowerCase() : value;
}

/** Whether two granted folders are the same folder or one contains the other (a mirror must never write into another mirror's tree, nor above or below it). */
export function mirrorRootsOverlap(a: string, b: string): boolean {
  const x = mirrorRootKey(a);
  const y = mirrorRootKey(b);
  if (x === y) return true;
  const sep = sepOf(a) === '\\' || sepOf(b) === '\\' ? '\\' : '/';
  const withSep = (v: string): string => (v.endsWith(sep) ? v : v + sep);
  return withSep(x).startsWith(withSep(y)) || withSep(y).startsWith(withSep(x));
}

/** A granted folder must be deeper than a drive or filesystem root and short enough that notebook folders and file names still fit. */
export function mirrorRootRefusal(root: unknown): 'not-absolute' | 'too-shallow' | 'too-long' | 'device-path' | null {
  if (typeof root !== 'string' || root.length === 0) return 'not-absolute';
  if (root.startsWith('\\\\?\\') || root.startsWith('\\\\.\\') || root.startsWith('//?/') || root.startsWith('//./')) return 'device-path';
  const drive = /^[A-Za-z]:[\\/]/.test(root);
  const unc = root.startsWith('\\\\') || root.startsWith('//');
  if (!drive && !unc && !root.startsWith('/')) return 'not-absolute';
  if (root.length > 160) return 'too-long';
  const parts = root.replace(/\\/g, '/').split('/').filter((p) => p.length > 0 && !/^[A-Za-z]:$/.test(p));
  // `C:\Notes` (one folder under the drive), `\\server\share\Notes` (a folder inside the share), `/home/me` (two levels)
  const needed = drive ? 1 : unc ? 3 : 2;
  return parts.length < needed ? 'too-shallow' : null;
}
