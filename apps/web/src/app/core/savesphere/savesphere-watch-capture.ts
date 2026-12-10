import {
  CAPTURE_DEFAULT_MAX_FILE_BYTES, CAPTURE_GLOBS_MAX, CAPTURE_GLOB_MAX_LENGTH, CAPTURE_MAX_MAX_FILE_BYTES, CAPTURE_MIN_MAX_FILE_BYTES,
} from '@dude-devtools/contracts/fs/watch-types';
import type { CaptureExistingPreview, CaptureImportResult, FolderCaptureSettings, FolderCaptureStatus, StartAtLoginSuggestion } from '@dude-devtools/contracts/fs/watch-types';
import { employerReminderRequired } from './savesphere-work-device';
import { formatBytes } from './savesphere-view-model';

/**
 * The pure rules of the watched-folder **Capture to SaveSphere** controls (32-SS3, Milestone 910 part B; PD-194, PD-193): the glob and size-limit editors (the same bounds the main process
 * enforces in `apps/desktop/watch-capture/capture-settings.ts`, taken from the shared constants in `@dude-devtools/contracts/fs/watch-types`), the status words, the existing-files preview and its two
 * step import, the employer-policy check and the start-at-login offer. No signal, no bridge call: the Watched Folders tool's panel only asks these what to show. Every sentence is fixed text;
 * nothing a folder or file contained is ever put in a message (the preview's sample paths are shown as data, in their own list).
 */

/** Destructive-Action Contract class of "Import N existing files": it writes captures to the Hub, never to the file system (the source files are read-only). */
export const WATCH_CAPTURE_CONSEQUENCE_CLASS = ['remote-write'] as const;
export const WATCH_CAPTURE_IMPORT_ACTION = 'savesphere.watch-import-existing';

export const WATCH_CAPTURE_READONLY_NOTE =
  'DUDE-DevTools only reads the files in this folder. It never moves, renames or deletes a source file, and a file you delete from the folder is not removed from SaveSphere: the copy already captured stays there. A file you change is captured again as a new version of the same item.';
export const WATCH_CAPTURE_GLOBS_NOTE =
  'One pattern per line, relative to the folder, for example "*.pdf" or "reports/**". Include empty means every file; exclude always wins. Temp and lock files and folders such as .git and node_modules are never captured.';
export const WATCH_CAPTURE_GLOBS_CHANGE_NOTE =
  'Changing the patterns lists the files that newly match as existing files, so you choose whether to import them. They are not captured automatically.';

// ---- Glob and size editors ---------------------------------------------------------------------------------------------------------------------

export type GlobKind = 'include' | 'exclude';
export type GlobParse = { readonly ok: true; readonly globs: readonly string[] } | { readonly ok: false; readonly message: string };

/** The editor's text as globs, with the bounds of the main process: at most 50, each 1 to 256 characters, no control character, relative (no drive, no leading backslash, no `..`). Blank lines are dropped, repeats kept once. */
export function parseGlobLines(text: string, kind: GlobKind): GlobParse {
  const globs: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const glob = line.trim();
    if (glob === '') continue;
    if (glob.length > CAPTURE_GLOB_MAX_LENGTH) return { ok: false, message: `A ${kind} pattern must be 1 to ${CAPTURE_GLOB_MAX_LENGTH} characters.` };
    if (/[\u0000-\u001f]/.test(glob)) return { ok: false, message: `A ${kind} pattern has a control character.` };
    if (/^[A-Za-z]:/.test(glob) || glob.startsWith('\\') || glob.split(/[\\/]/).includes('..')) return { ok: false, message: `A ${kind} pattern must be relative to the folder (no drive letter, no "..").` };
    if (!globs.includes(glob)) globs.push(glob);
  }
  if (globs.length > CAPTURE_GLOBS_MAX) return { ok: false, message: `At most ${CAPTURE_GLOBS_MAX} ${kind} patterns are allowed.` };
  return { ok: true, globs };
}

export const globsToText = (globs: readonly string[]): string => globs.join('\n');

export type SizeUnit = 'MiB' | 'GiB';
export const SIZE_UNITS: readonly SizeUnit[] = ['MiB', 'GiB'];
const UNIT_BYTES: Readonly<Record<SizeUnit, number>> = { MiB: 1024 * 1024, GiB: 1024 * 1024 * 1024 };
export const SIZE_LIMIT_MESSAGE = 'The file size limit must be from 1 KiB to 4 GiB.';

export type SizeParse = { readonly ok: true; readonly bytes: number } | { readonly ok: false; readonly message: string };

/** A typed size (a decimal is fine, "0.5") in MiB or GiB as whole bytes, within 1 KiB to 4 GiB. */
export function parseSizeLimit(text: string, unit: SizeUnit): SizeParse {
  const trimmed = text.trim();
  if (trimmed === '' || !/^\d+(\.\d+)?$/.test(trimmed)) return { ok: false, message: 'Type the size as a number, for example 1 or 0.5.' };
  const bytes = Math.round(Number(trimmed) * UNIT_BYTES[unit]);
  if (!Number.isSafeInteger(bytes) || bytes < CAPTURE_MIN_MAX_FILE_BYTES || bytes > CAPTURE_MAX_MAX_FILE_BYTES) return { ok: false, message: SIZE_LIMIT_MESSAGE };
  return { ok: true, bytes };
}

/** A stored limit as the editor's number and unit: whole GiB read as GiB, everything else in MiB (up to three decimals, trailing zeros removed). */
export function sizeLimitToField(bytes: number): { readonly text: string; readonly unit: SizeUnit } {
  if (bytes >= UNIT_BYTES.GiB && bytes % UNIT_BYTES.GiB === 0) return { text: String(bytes / UNIT_BYTES.GiB), unit: 'GiB' };
  return { text: String(Number((bytes / UNIT_BYTES.MiB).toFixed(3))), unit: 'MiB' };
}

export interface CaptureDraft {
  readonly include: string;
  readonly exclude: string;
  readonly sizeText: string;
  readonly sizeUnit: SizeUnit;
}

export function draftFromSettings(settings: FolderCaptureSettings | undefined): CaptureDraft {
  const size = sizeLimitToField(settings?.maxFileBytes ?? CAPTURE_DEFAULT_MAX_FILE_BYTES);
  return { include: globsToText(settings?.include ?? []), exclude: globsToText(settings?.exclude ?? []), sizeText: size.text, sizeUnit: size.unit };
}

export interface CaptureDraftErrors { readonly include?: string; readonly exclude?: string; readonly size?: string }
export type CaptureDraftCheck =
  | { readonly ok: true; readonly include: readonly string[]; readonly exclude: readonly string[]; readonly maxFileBytes: number }
  | { readonly ok: false; readonly errors: CaptureDraftErrors };

export function checkCaptureDraft(draft: CaptureDraft): CaptureDraftCheck {
  const include = parseGlobLines(draft.include, 'include');
  const exclude = parseGlobLines(draft.exclude, 'exclude');
  const size = parseSizeLimit(draft.sizeText, draft.sizeUnit);
  if (include.ok && exclude.ok && size.ok) return { ok: true, include: include.globs, exclude: exclude.globs, maxFileBytes: size.bytes };
  return { ok: false, errors: { ...(include.ok ? {} : { include: include.message }), ...(exclude.ok ? {} : { exclude: exclude.message }), ...(size.ok ? {} : { size: size.message }) } };
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((glob) => b.includes(glob));

export interface DraftDiff { readonly changed: boolean; readonly globsChanged: boolean }

/** What saving the draft would change against the saved settings. A valid draft only. */
export function diffDraft(saved: FolderCaptureSettings | undefined, check: Extract<CaptureDraftCheck, { ok: true }>): DraftDiff {
  const include = saved?.include ?? [];
  const exclude = saved?.exclude ?? [];
  const globsChanged = !sameSet(include, check.include) || !sameSet(exclude, check.exclude);
  return { globsChanged, changed: globsChanged || (saved?.maxFileBytes ?? CAPTURE_DEFAULT_MAX_FILE_BYTES) !== check.maxFileBytes };
}

/** The full settings the bridge is sent: always the whole object, so the main process never merges against a stale copy. */
export function settingsFrom(check: Extract<CaptureDraftCheck, { ok: true }>, enabled: boolean): FolderCaptureSettings {
  return { enabled, include: [...check.include], exclude: [...check.exclude], maxFileBytes: check.maxFileBytes };
}

// ---- Turning capture on --------------------------------------------------------------------------------------------------------------------------

export type EnableCheck = { readonly ok: true } | { readonly ok: false; readonly message: string };

/** Whether the employer-policy reminder stands in front of turning capture on (a Work device, PD-193). */
export const captureReminderRequired = (workDevice: boolean): boolean => employerReminderRequired('watched-folders', { workDevice });

/** Turning capture on needs the acknowledgement whenever the reminder applies. */
export function checkCaptureEnable(context: { readonly workDevice: boolean; readonly acknowledged: boolean }): EnableCheck {
  if (captureReminderRequired(context.workDevice) && !context.acknowledged) return { ok: false, message: 'Tick the box to confirm your employer allows this before you turn capture on.' };
  return { ok: true };
}

export interface EnableCopy {
  /** The label of the button that turns capture on. */
  readonly button: string;
  /** Said when background watching is off: capture only runs while it is on, and the button turns it on too. */
  readonly watchingNote: string | null;
}

export function enableCopy(globalWatching: boolean): EnableCopy {
  return globalWatching
    ? { button: 'Turn on capture', watchingNote: null }
    : { button: 'Turn on capture and background watching', watchingNote: 'Background watching is off, and capture only runs while it is on. This turns background watching on for every folder that is switched on; you can turn it off again at the top of this page.' };
}

// ---- Status ----------------------------------------------------------------------------------------------------------------------------------

export type CaptureTone = 'off' | 'ok' | 'busy' | 'warn' | 'error';

/** Closed codes the capture service reports as `lastError`; an unknown one (a newer build) reads as a generic problem, never as the raw code. */
export const CAPTURE_ERROR_LABELS: Readonly<Record<string, string>> = {
  'agent-unavailable': 'The Device Agent is not running. Changes wait and are sent when it is back; nothing is lost.',
  'no-device': 'This device has no Device Agent identity yet, so captures cannot be queued.',
  'folder-unavailable': 'The folder cannot be read (an unplugged drive or a dropped network share). Nothing is treated as removed.',
  'scan-failed': 'The last scan did not finish. DUDE-DevTools will try again.',
};
export const describeCaptureError = (code: string | null): string | null => (code === null ? null : (CAPTURE_ERROR_LABELS[code] ?? 'The last scan reported a problem. DUDE-DevTools will try again.'));

export const SKIPPED_NOTE = 'A file is skipped when it is over the size limit, is a shortcut or link, is empty, is a note too large to read, or cannot be read right now.';

export interface CaptureStatusContext {
  /** The saved capture setting of the folder. */
  readonly settingEnabled: boolean;
  /** The global Background watching switch. */
  readonly globalWatching: boolean;
  /** The folder's own On box. */
  readonly folderOn: boolean;
  /** The folder's access is still granted. */
  readonly folderAvailable: boolean;
}

export interface StatusRow { readonly key: string; readonly label: string; readonly value: string }

export interface CaptureStatusView {
  readonly tone: CaptureTone;
  /** A glyph beside the word: colour is never the only signal. */
  readonly glyph: string;
  readonly word: string;
  readonly detail: string | null;
  readonly catchingUp: boolean;
  readonly rows: readonly StatusRow[];
  readonly error: string | null;
}

const count = (n: number): string => n.toLocaleString();

function formatWhen(iso: string | null): string {
  if (iso === null) return 'not yet';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'unknown' : date.toLocaleString();
}

function unavailableReason(context: CaptureStatusContext): string {
  if (!context.globalWatching) return 'Background watching is off, so nothing is captured right now.';
  if (!context.folderOn) return 'This folder is switched off (its On box), so nothing is captured right now.';
  if (!context.folderAvailable) return 'DUDE-DevTools no longer has access to this folder. Remove it and add it again.';
  return 'The capture service cannot be reached on this device right now. Captures resume when it is back.';
}

const progressText = (status: FolderCaptureStatus): string | null => {
  const progress = status.progress;
  if (progress === null) return null;
  return progress.total === null ? `${count(progress.done)} files checked so far` : `${count(progress.done)} of ${count(progress.total)} files`;
};

export function captureStatusView(status: FolderCaptureStatus | undefined, context: CaptureStatusContext): CaptureStatusView {
  if (!context.settingEnabled) {
    return { tone: 'off', glyph: '-', word: 'Off', detail: 'Capture to SaveSphere is off for this folder.', catchingUp: false, rows: [], error: null };
  }
  const error = describeCaptureError(status?.lastError ?? null);
  let tone: CaptureTone = 'ok';
  let glyph = '✓';
  let word = 'Capturing';
  let detail: string | null = 'New and changed files are sent to SaveSphere once they stop changing.';
  let catchingUp = false;
  switch (status?.phase) {
    case undefined:
      tone = 'busy'; glyph = '…'; word = 'Starting'; detail = 'Waiting for the first status from the capture service.';
      break;
    case 'unavailable':
      tone = 'warn'; glyph = '!'; word = 'Paused'; detail = unavailableReason(context);
      break;
    case 'baseline':
      tone = 'busy'; glyph = '…'; word = 'Listing existing files'; detail = 'Nothing is sent while the files already in the folder are listed.';
      break;
    case 'scanning':
      tone = 'busy'; glyph = '…'; word = 'Catching up'; catchingUp = true; detail = ['Checking for changes made while DUDE-DevTools was closed.', progressText(status)].filter(Boolean).join(' ');
      break;
    case 'importing':
      tone = 'busy'; glyph = '…'; word = 'Importing existing files'; detail = progressText(status);
      break;
    case 'off':
      tone = 'warn'; glyph = '!'; word = 'Starting'; detail = 'Capture is turning on.';
      break;
    case 'idle':
      if (error !== null) { tone = 'error'; glyph = '×'; word = 'Needs attention'; detail = null; }
      break;
  }
  const rows: StatusRow[] = [];
  if (status !== undefined) {
    rows.push({ key: 'captured', label: 'Captured', value: status.newVersions > 0 ? `${count(status.captured)} (${count(status.newVersions)} new versions)` : count(status.captured) });
    rows.push({ key: 'skipped', label: 'Skipped', value: count(status.skipped) });
    if (status.failed > 0) rows.push({ key: 'failed', label: 'Failed, will retry', value: count(status.failed) });
    if (status.pending > 0) rows.push({ key: 'pending', label: 'Waiting to be sent', value: count(status.pending) });
    if (status.existingNotImported > 0) rows.push({ key: 'existing', label: 'Existing files not imported', value: count(status.existingNotImported) });
    if (status.gone > 0) rows.push({ key: 'gone', label: 'No longer in the folder', value: `${count(status.gone)} (kept in SaveSphere)` });
    rows.push({ key: 'scan', label: 'Last scan', value: formatWhen(status.lastScanAt) });
  }
  return { tone, glyph, word, detail, catchingUp, rows, error };
}

// ---- Existing files: preview, then a confirmed import -------------------------------------------------------------------------------------

export interface PreviewView {
  readonly headline: string;
  readonly rows: readonly StatusRow[];
  readonly samples: readonly string[];
  readonly truncatedNote: string | null;
  /** True when there is something to import and the single-use token has not run out. */
  readonly canImport: boolean;
  readonly expired: boolean;
  readonly importLabel: string;
  readonly sentNote: string;
}

export const PREVIEW_NOTHING_SENT = 'Nothing has been sent yet. This preview only counted the files.';
export const PREVIEW_CONFIRM_NOTE = 'Importing sends a copy of each of these files to your Hub. The files in your folder are not changed. Do this only if you want these files in SaveSphere.';
export const PREVIEW_EXPIRED_NOTE = 'This preview ran out after 60 seconds. Preview again to import.';
export const IMPORT_DECLINE_LABEL = "Don't import existing files";

/** Whether the preview's single-use token is past its expiry (`expiresAt` is the main process's clock, the same machine). */
export const previewExpired = (preview: Pick<CaptureExistingPreview, 'expiresAt'>, nowMs: number): boolean => {
  const at = Date.parse(preview.expiresAt);
  return Number.isNaN(at) || nowMs >= at;
};

export function previewView(preview: CaptureExistingPreview, nowMs: number): PreviewView {
  const expired = previewExpired(preview, nowMs);
  const rows: StatusRow[] = [
    { key: 'files', label: 'Files to import', value: `${count(preview.files)} (${formatBytes(preview.bytes)})` },
    { key: 'notes', label: 'Markdown notes among them', value: count(preview.noteFiles) },
  ];
  if (preview.skippedTooLarge > 0) rows.push({ key: 'too-large', label: 'Skipped: over the size limit', value: count(preview.skippedTooLarge) });
  if (preview.skippedOther > 0) rows.push({ key: 'other', label: 'Skipped: links, empty or unreadable', value: count(preview.skippedOther) });
  return {
    headline: preview.files === 0 ? 'No existing files would be imported.' : `${count(preview.files)} existing ${preview.files === 1 ? 'file' : 'files'} would be imported.`,
    rows,
    samples: preview.samples,
    truncatedNote: preview.truncated ? 'The folder is very large, so only the first files were counted. The real import may be bigger.' : null,
    canImport: preview.files > 0 && !expired,
    expired,
    importLabel: `Import ${count(preview.files)} existing ${preview.files === 1 ? 'file' : 'files'}`,
    sentNote: PREVIEW_NOTHING_SENT,
  };
}

/** The flow of one folder's existing-files import. `previewing` and `importing` are the in-flight states a double click must not repeat. */
export type ImportFlow =
  | { readonly kind: 'closed' }
  | { readonly kind: 'previewing' }
  | { readonly kind: 'preview'; readonly preview: CaptureExistingPreview }
  | { readonly kind: 'importing' }
  | { readonly kind: 'done'; readonly result: CaptureImportResult }
  | { readonly kind: 'failed'; readonly message: string };

export const IMPORT_CLOSED: ImportFlow = { kind: 'closed' };

/** Preview may start from any state that is not already working. */
export const canStartPreview = (flow: ImportFlow): boolean => flow.kind !== 'previewing' && flow.kind !== 'importing';

/** Only a preview that is current (not expired, something to import) may send, and only once: `importing` and every later state refuse. */
export const canStartImport = (flow: ImportFlow, nowMs: number): flow is Extract<ImportFlow, { kind: 'preview' }> =>
  flow.kind === 'preview' && flow.preview.files > 0 && !previewExpired(flow.preview, nowMs);

export function importResultView(result: CaptureImportResult): { readonly headline: string; readonly detail: string } {
  const sent = `${count(result.submitted)} ${result.submitted === 1 ? 'file was' : 'files were'} sent to SaveSphere.`;
  const parts: string[] = [];
  if (result.skipped > 0) parts.push(`${count(result.skipped)} skipped`);
  if (result.failed > 0) parts.push(`${count(result.failed)} failed and will be retried by the next scan`);
  return { headline: sent, detail: parts.length ? `${parts.join(', ')}.` : 'Nothing was skipped.' };
}

// ---- Start at login ---------------------------------------------------------------------------------------------------------------------------

export const LOGIN_OFFER_TITLE = 'Catch up on changes when you sign in?';
export const LOGIN_OFFER_TEXT =
  'Watched folders are only watched while DUDE-DevTools is running. Starting DUDE-DevTools when you sign in to Windows lets it catch up on files that changed while it was closed. This uses the existing "Start DUDE-DevTools when I sign in" setting, and you can change it in Settings at any time.';

/** The inline offer shows once capture is on for a folder, when the app can register for sign-in, the setting is off and "Not now" was not chosen on this device. */
export function shouldOfferStartAtLogin(context: { readonly suggestion: StartAtLoginSuggestion | null; readonly dismissed: boolean; readonly anyCaptureOn: boolean }): boolean {
  const suggestion = context.suggestion;
  return !!suggestion && suggestion.supported && !suggestion.enabled && suggestion.suggest && context.anyCaptureOn && !context.dismissed;
}
