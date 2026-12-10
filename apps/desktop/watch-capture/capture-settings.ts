import picomatch from 'picomatch';
import {
  CAPTURE_GLOBS_MAX, CAPTURE_GLOB_MAX_LENGTH, CAPTURE_MAX_MAX_FILE_BYTES, CAPTURE_MIN_MAX_FILE_BYTES, DEFAULT_FOLDER_CAPTURE_SETTINGS,
} from '@dude-devtools/contracts/fs/watch-types';
import type { FolderCaptureSettings } from '@dude-devtools/contracts/fs/watch-types';
import { createPathFilter, DEFAULT_WALK_OPTIONS } from '@dude-devtools/tool-engine/shared/fs/walk-filter';
import { isNoise } from '../fs-watch-logic';

/**
 * Capture to SaveSphere settings of one watched folder (32-SS3, Milestone 910, PD-194): the strict parser for what the renderer sends, and the include/exclude filter built from them.
 * Pure: no file system, no Electron.
 */

/** Names that are never captured, whatever the globs say: editor, Office, browser-download and sync temp files, plus the folders the Phase 29 walker already skips. */
export const CAPTURE_TEMP_EXCLUDES: readonly string[] = ['~$*', '*.tmp', '*.temp', '*.part', '*.partial', '*.crdownload', '*.swp', '.~lock.*', '.DS_Store', '.dude-*'];

/** Notes are `.md` files (PD-194); every other file becomes a file item. */
export const isNoteName = (relPath: string): boolean => /\.md$/i.test(relPath);

const SETTINGS_KEYS = ['enabled', 'include', 'exclude', 'maxFileBytes'] as const;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v) as object | null);

function parseGlobs(value: unknown, label: string): { ok: true; globs: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: `${label} must be a list of globs.` };
  if (value.length > CAPTURE_GLOBS_MAX) return { ok: false, error: `At most ${CAPTURE_GLOBS_MAX} ${label} globs are allowed.` };
  const globs: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') return { ok: false, error: `${label} globs must be text.` };
    const glob = raw.trim();
    if (glob.length < 1 || glob.length > CAPTURE_GLOB_MAX_LENGTH) return { ok: false, error: `A ${label} glob must be 1 to ${CAPTURE_GLOB_MAX_LENGTH} characters.` };
    if (/[\u0000-\u001f]/.test(glob)) return { ok: false, error: `A ${label} glob has a control character.` };
    if (/^[A-Za-z]:/.test(glob) || glob.startsWith('\\') || glob.split(/[\\/]/).includes('..')) return { ok: false, error: `A ${label} glob must be relative to the folder (no drive, no "..").` };
    try { picomatch(glob); } catch { return { ok: false, error: `"${glob.slice(0, 40)}" is not a valid glob.` }; }
    if (!globs.includes(glob)) globs.push(glob);
  }
  return { ok: true, globs };
}

/**
 * Validates a settings object from the renderer. Unknown keys refuse the whole object; a key that is missing keeps its `current` value (or the default), so a partial update works.
 * `maxFileBytes` is an integer from 1 KiB to 4 GiB (the Agent's staging copy refuses more).
 */
export function parseCaptureSettings(raw: unknown, current: FolderCaptureSettings = DEFAULT_FOLDER_CAPTURE_SETTINGS): { ok: true; settings: FolderCaptureSettings } | { ok: false; error: string } {
  if (!isPlain(raw)) return { ok: false, error: 'Capture settings must be an object.' };
  for (const key of Object.keys(raw)) if (!(SETTINGS_KEYS as readonly string[]).includes(key)) return { ok: false, error: 'Capture settings have an unknown field.' };
  let enabled = current.enabled;
  if (raw['enabled'] !== undefined) {
    if (typeof raw['enabled'] !== 'boolean') return { ok: false, error: 'enabled must be true or false.' };
    enabled = raw['enabled'];
  }
  let include = [...current.include];
  if (raw['include'] !== undefined) {
    const parsed = parseGlobs(raw['include'], 'include');
    if (!parsed.ok) return parsed;
    include = parsed.globs;
  }
  let exclude = [...current.exclude];
  if (raw['exclude'] !== undefined) {
    const parsed = parseGlobs(raw['exclude'], 'exclude');
    if (!parsed.ok) return parsed;
    exclude = parsed.globs;
  }
  let maxFileBytes = current.maxFileBytes;
  if (raw['maxFileBytes'] !== undefined) {
    const n = raw['maxFileBytes'];
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < CAPTURE_MIN_MAX_FILE_BYTES || n > CAPTURE_MAX_MAX_FILE_BYTES) return { ok: false, error: 'The file size limit must be from 1 KiB to 4 GiB.' };
    maxFileBytes = n;
  }
  return { ok: true, settings: { enabled, include, exclude, maxFileBytes } };
}

/** Re-reads settings from the persisted folders doc: anything that does not parse falls back to off with defaults (a damaged doc never turns capture on). */
export function sanitizeStoredCapture(raw: unknown): FolderCaptureSettings | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = parseCaptureSettings(raw);
  return parsed.ok ? parsed.settings : { ...DEFAULT_FOLDER_CAPTURE_SETTINGS };
}

export interface CaptureFilter {
  /** A directory or file (folder-relative posix path) the walker must not enter or capture: the temp-file names, the default excludes (`.git`, `node_modules`...) and the folder's own excludes. */
  excluded(relPath: string): boolean;
  /** Whether a file passes the include globs (always true with no include globs). Exclusion is checked separately and wins. */
  included(relPath: string): boolean;
}

export function createCaptureFilter(settings: Pick<FolderCaptureSettings, 'include' | 'exclude'>): CaptureFilter {
  const filter = createPathFilter({ ...DEFAULT_WALK_OPTIONS, useGitignore: false, include: [...settings.include], exclude: [...CAPTURE_TEMP_EXCLUDES, ...settings.exclude] });
  return {
    excluded: (relPath) => isNoise(relPath, (path, name) => filter.excluded(path, name)),
    included: (relPath) => filter.fileIncluded({ path: relPath, size: 0, mtimeMs: 0 }),
  };
}
