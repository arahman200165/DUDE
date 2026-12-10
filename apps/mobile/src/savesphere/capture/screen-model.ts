import { CAPTURE_FILES_MAX, CAPTURE_REMARK_MAX_LENGTH, CAPTURE_TEXT_MAX_BYTES, CAPTURE_URL_MAX_LENGTH } from '@dude-devtools/savesphere/limits';
import { SAVE_STATE_LABELS } from '@dude-devtools/savesphere/save-state';
import { hostOfUrl, normalizeUrl } from '@dude-devtools/savesphere/url';
import { utf8ByteLength } from '@dude-devtools/savesphere/text-bytes';
import { formatBytes, formatRelativeTime, plural } from '../format';
import { CAPTURE_MODES, type CaptureLink, type CaptureMode } from './capture-link';
import { isCaptureKey } from './format';
import type { CaptureEntryView } from './reconcile';
import { CAPTURE_BLOCK_MESSAGES, type CaptureBlockReason, type DrainResult } from './runner';
import { CaptureQueueError, type CaptureDraft, type CaptureFileDraft } from './store';

/**
 * The pure half of the Android capture screen (32-SS3, Milestone 902 part C, PD-164, PD-186): route parameters, the mode, input checks, the draft the part A store saves, the local
 * acknowledgement, the Waiting to upload rows, the blocked-state banner and the two-step discard. `src/screens/savesphere-capture-screen.tsx` only renders what this returns and calls the
 * store, the pickers and the foreground drain seam; nothing here touches a file, the network or a native module, so a node spec covers all of it. No content is ever logged.
 */

// ---- Route parameters and mode ---------------------------------------------------------------------------------------------------------------------

export interface CaptureRouteParams {
  readonly mode?: string | readonly string[];
  readonly shared?: string | readonly string[];
}
const first = (value: string | readonly string[] | undefined): string | null => (typeof value === 'string' ? value : value?.[0] ?? null);

/**
 * The validated parameters of `/savesphere/capture` (what `useLocalSearchParams` gives). Strict, like the link parser: `shared` must be a UUIDv7 queue key and wins over `mode`; `mode` must be
 * one of the fixed words; anything else, or no parameters at all, is the bare route (`{}`), which is valid.
 */
export function parseCaptureRouteParams(params: CaptureRouteParams): CaptureLink {
  const shared = first(params.shared);
  if (shared !== null && isCaptureKey(shared)) return { shared };
  const mode = first(params.mode);
  if (mode !== null && (CAPTURE_MODES as readonly string[]).includes(mode)) return { mode: mode as CaptureMode };
  return {};
}

export interface ModeChoice {
  readonly id: CaptureMode;
  readonly label: string;
  readonly hint: string;
}
export const MODE_CHOICES: readonly ModeChoice[] = [
  { id: 'note', label: 'Note', hint: 'Type or paste text' },
  { id: 'link', label: 'Link', hint: 'Save a web address as a bookmark' },
  { id: 'photo', label: 'Photo and files', hint: 'Take a photo, or choose photos and files' },
];

/** The mode a route opens in: the one it names, else Note (a shared capture is shown over the Note form). */
export const initialMode = (link: CaptureLink): CaptureMode => link.mode ?? 'note';

// ---- Input checks ----------------------------------------------------------------------------------------------------------------------------------

export type NoteCheck =
  | { readonly ok: true; readonly summary: string }
  | { readonly ok: false; readonly empty: boolean; readonly message: string };

export function checkNote(text: string): NoteCheck {
  if (text.trim() === '') return { ok: false, empty: true, message: 'Type or paste something to save.' };
  const bytes = utf8ByteLength(text);
  if (bytes > CAPTURE_TEXT_MAX_BYTES) return { ok: false, empty: false, message: `This text is ${formatBytes(bytes)}, over the 256 KiB the Hub accepts. Save a shorter note, or attach it as a file.` };
  return { ok: true, summary: `${plural(text.length, 'character', 'characters')}, ${formatBytes(bytes)} of 256 KiB` };
}

export type LinkCheck =
  | { readonly ok: true; readonly url: string; readonly host: string; readonly summary: string }
  | { readonly ok: false; readonly empty: boolean; readonly message: string };

/** A link must be one `http` or `https` address. The summary says how it will be saved: a bookmark for its host; this phone sends only the address and the Hub fetches the page. */
export function checkLink(input: string): LinkCheck {
  const text = input.trim();
  if (text === '') return { ok: false, empty: true, message: 'Paste or type a web address.' };
  if (text.length > CAPTURE_URL_MAX_LENGTH) return { ok: false, empty: false, message: `This address is longer than ${CAPTURE_URL_MAX_LENGTH.toLocaleString('en-US')} characters, which the Hub does not accept.` };
  if (/\s/.test(text)) return { ok: false, empty: false, message: 'A link has no spaces. Remove them, or save the text as a note.' };
  if (normalizeUrl(text) === null) {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
    const other = scheme !== null && !/^https?$/i.test(scheme[1] ?? '') && !/^[^/]*:\d+(\/|$)/.test(text);
    return { ok: false, empty: false, message: other ? 'Only http and https links can be saved. Save anything else as a note.' : 'Start the link with https:// or http://.' };
  }
  const host = hostOfUrl(text);
  if (host === null) return { ok: false, empty: false, message: 'This does not look like a web address.' };
  return { ok: true, url: text, host, summary: `Will be saved as a bookmark for ${host}. This phone sends only the address; the Hub fetches the page itself.` };
}

export function checkRemark(remark: string): string | null {
  return remark.trim().length > CAPTURE_REMARK_MAX_LENGTH ? `The remark is longer than ${CAPTURE_REMARK_MAX_LENGTH.toLocaleString('en-US')} characters.` : null;
}

// ---- Picked files ----------------------------------------------------------------------------------------------------------------------------------

/** What `expo-document-picker` and `expo-image-picker` assets have in common (both name the file differently). */
export interface PickerAsset {
  readonly uri: string;
  readonly name?: string | null;
  readonly fileName?: string | null;
  readonly mimeType?: string | null;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', pdf: 'application/pdf',
  txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv', mp4: 'video/mp4', zip: 'application/zip',
};
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
const isFileUri = (uri: string): boolean => uri.startsWith('file://') || uri.startsWith('content://');

/** A picker asset as a capture file, or null when its address is not a `file:` or `content:` URI (it could not be copied). Name and MIME type fall back to something the queue accepts. */
export function fileDraftOf(asset: PickerAsset, index: number): CaptureFileDraft | null {
  if (!isFileUri(asset.uri)) return null;
  const tail = decodeSegment(asset.uri.split(/[?#]/)[0]?.split('/').pop() ?? '');
  const name = (asset.name ?? asset.fileName ?? '').trim() || tail || `file-${index + 1}`;
  const extension = /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase();
  const declared = asset.mimeType?.trim() ?? '';
  const mime = MIME.test(declared) && declared !== '*/*' ? declared : (extension === undefined ? undefined : MIME_BY_EXTENSION[extension]) ?? 'application/octet-stream';
  return { sourceUri: asset.uri, name, mime };
}
function decodeSegment(segment: string): string {
  try { return decodeURIComponent(segment); } catch { return segment; }
}

/** Adds [added] to [current]: the same source twice is kept once and the total never passes `CAPTURE_FILES_MAX` (`dropped` says how many did not fit). */
export function mergePickedFiles(current: readonly CaptureFileDraft[], added: readonly CaptureFileDraft[]): { readonly files: readonly CaptureFileDraft[]; readonly dropped: number } {
  const files = [...current];
  let dropped = 0;
  for (const file of added) {
    if (files.some((existing) => existing.sourceUri === file.sourceUri)) continue;
    if (files.length >= CAPTURE_FILES_MAX) { dropped += 1; continue; }
    files.push(file);
  }
  return { files, dropped };
}
export const droppedFilesMessage = (dropped: number): string | null => (dropped > 0 ? `${plural(dropped, 'file was', 'files were')} left out: a capture holds at most ${CAPTURE_FILES_MAX} files.` : null);

// ---- The draft -------------------------------------------------------------------------------------------------------------------------------------

export interface CaptureForm {
  readonly mode: CaptureMode;
  readonly text: string;
  readonly link: string;
  readonly remark: string;
  readonly files: readonly CaptureFileDraft[];
}
export const EMPTY_FORM: CaptureForm = { mode: 'note', text: '', link: '', remark: '', files: [] };

export type DraftResult = { readonly ok: true; readonly draft: CaptureDraft } | { readonly ok: false; readonly message: string };

/** What Save would write, or the sentence that says why not. Only the active mode's input counts; the remark goes with any of them. */
export function buildDraft(form: CaptureForm): DraftResult {
  const remarkProblem = checkRemark(form.remark);
  if (remarkProblem !== null) return { ok: false, message: remarkProblem };
  const remark = form.remark.trim() === '' ? {} : { remark: form.remark.trim() };
  if (form.mode === 'note') {
    const note = checkNote(form.text);
    return note.ok ? { ok: true, draft: { text: form.text, ...remark } } : { ok: false, message: note.message };
  }
  if (form.mode === 'link') {
    const link = checkLink(form.link);
    return link.ok ? { ok: true, draft: { url: link.url, ...remark } } : { ok: false, message: link.message };
  }
  if (form.files.length === 0) return { ok: false, message: 'Take a photo, or choose photos or files, to save.' };
  if (form.files.length > CAPTURE_FILES_MAX) return { ok: false, message: `A capture holds at most ${CAPTURE_FILES_MAX} files.` };
  return { ok: true, draft: { files: form.files, ...remark } };
}

/** The sentence for a store refusal (`CaptureQueueError.code`), never the error's own text. */
export function createErrorMessage(error: unknown): string {
  if (!(error instanceof CaptureQueueError)) return 'The capture could not be saved on this phone. Check its free space and try again.';
  switch (error.code) {
    case 'empty': return 'There is nothing to capture yet.';
    case 'too-large': return 'The text is over 256 KiB. Save a shorter note, or attach it as a file.';
    case 'too-many-files': return `A capture holds at most ${CAPTURE_FILES_MAX} files.`;
    case 'file-unreadable': return 'A file could not be copied. It may have been moved or deleted, or this phone is out of space. Choose it again.';
    case 'invalid': return 'A field is too long. Shorten the remark or the link.';
    default: return 'The capture could not be saved on this phone.';
  }
}

// ---- The local acknowledgement ---------------------------------------------------------------------------------------------------------------------

/** PD-186: a text or link capture is acknowledged locally within 200 ms of Save. Files are copied first, so their time depends on size and has no budget. */
export const ACK_BUDGET_MS = 200;

export interface AckInfo {
  /** Always the PD-164 word `locally saved`. */
  readonly label: string;
  readonly elapsedMs: number;
  /** True or false for a capture with no files; null for one with files (no budget). */
  readonly withinBudget: boolean | null;
  readonly announcement: string;
}
export function describeAck(startedAt: number, savedAt: number, fileCount: number): AckInfo {
  const elapsedMs = Math.max(0, savedAt - startedAt);
  const label = SAVE_STATE_LABELS['locally-saved'];
  return {
    label, elapsedMs, withinBudget: fileCount === 0 ? elapsedMs <= ACK_BUDGET_MS : null,
    announcement: fileCount === 0 ? `${label}. It will upload when the Hub can be reached.` : `${label}: ${plural(fileCount, 'file', 'files')} copied to this phone. They will upload when the Hub can be reached.`,
  };
}

// ---- Availability and the blocked banner -----------------------------------------------------------------------------------------------------------

export interface CaptureAvailability {
  /** Saving always works (the queue is on the phone); this says whether anything can reach the Hub now. */
  readonly canUpload: boolean;
  readonly reason: CaptureBlockReason | null;
}
/** `snapshot` is the SaveSphere runtime's (`connected`, `categoryOn`); null is the memory facade or a runtime that is not ready: no Hub to reach. */
export function captureAvailability(snapshot: { readonly connected: boolean; readonly categoryOn: boolean } | null): CaptureAvailability {
  if (snapshot === null || !snapshot.connected) return { canUpload: false, reason: 'not-enrolled' };
  if (!snapshot.categoryOn) return { canUpload: false, reason: 'category-off' };
  return { canUpload: true, reason: null };
}

export const BLOCK_TITLES: Record<CaptureBlockReason, string> = {
  offline: 'Waiting for Hub',
  'not-enrolled': 'Waiting for Hub',
  'device-refused': 'Hub refused this device',
  'category-off': 'SaveSphere is off',
  'hub-unavailable': 'Waiting for Hub',
};
export interface CaptureBanner {
  readonly reason: CaptureBlockReason;
  readonly title: string;
  readonly message: string;
  readonly tone: 'warn' | 'error';
}
/** The visible reason captures are waiting: what this phone already knows (not connected, SaveSphere off) wins over what the last upload pass found. Null when nothing blocks. */
export function captureBanner(availability: CaptureAvailability, drain: DrainResult | null): CaptureBanner | null {
  const reason = availability.reason ?? drain?.blocked ?? null;
  if (reason === null) return null;
  return { reason, title: BLOCK_TITLES[reason], message: CAPTURE_BLOCK_MESSAGES[reason], tone: reason === 'device-refused' || reason === 'hub-unavailable' ? 'error' : 'warn' };
}

/** One line about the last upload pass, or null when it had nothing to report. */
export function describeDrain(result: DrainResult | null): string | null {
  if (result === null) return null;
  const parts: string[] = [];
  if (result.sent > 0) parts.push(`${plural(result.sent, 'capture', 'captures')} sent to the Hub`);
  if (result.failed > 0) parts.push(`${plural(result.failed, 'capture', 'captures')} failed`);
  if (result.retrying > 0) parts.push(`${plural(result.retrying, 'capture', 'captures')} will be retried`);
  if (parts.length === 0) return null;
  const line = parts.join(', ');
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}.`;
}

// ---- Waiting to upload -----------------------------------------------------------------------------------------------------------------------------

export type RowTone = 'warn' | 'busy' | 'error';
const ROW_TONES: Record<CaptureEntryView['state'], RowTone> = { 'locally-saved': 'warn', 'pending-upload': 'busy', failed: 'error', unreadable: 'error' };

export interface CaptureRowModel {
  readonly key: string;
  readonly state: CaptureEntryView['state'];
  /** The PD-164 word. */
  readonly label: string;
  readonly tone: RowTone;
  readonly preview: string;
  readonly detail: string;
  readonly failureMessage: string | null;
  readonly canRetry: boolean;
  readonly highlighted: boolean;
  readonly accessibilityLabel: string;
}

function detailOf(entry: CaptureEntryView, now: number): string {
  const parts: string[] = [];
  if (entry.fileCount > 0) parts.push(`${plural(entry.fileCount, 'file', 'files')}, ${formatBytes(entry.totalBytes)}`);
  if (entry.state === 'pending-upload' && entry.fileCount > 0 && entry.filesUploaded > 0 && entry.filesUploaded < entry.fileCount) parts.push(`uploading, ${entry.filesUploaded} of ${entry.fileCount} files`);
  else if (entry.state === 'pending-upload' && entry.nextAttemptAt !== null && entry.nextAttemptAt > now) parts.push(`will retry ${retryIn(entry.nextAttemptAt - now)}`);
  if (entry.attempts > 1 && entry.state !== 'failed') parts.push(`tried ${entry.attempts} times`);
  if (entry.createdAt > 0) parts.push(formatRelativeTime(new Date(entry.createdAt).toISOString(), now));
  return parts.join(' · ');
}
/** `in 30 s`, `in 5 min`, `in 2 h`. */
export function retryIn(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `in ${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `in ${minutes} min` : `in ${Math.round(minutes / 60)} h`;
}

/** The queue as rows: the capture a share just made (`shared`) first, then the newest first. */
export function toCaptureRows(entries: readonly CaptureEntryView[], now: number, shared: string | null): CaptureRowModel[] {
  const rows = entries.map((entry, index): CaptureRowModel & { readonly index: number } => {
    const detail = detailOf(entry, now);
    return {
      index, key: entry.key, state: entry.state, label: entry.label, tone: ROW_TONES[entry.state], preview: entry.preview, detail, failureMessage: entry.failureMessage, canRetry: entry.canRetry,
      highlighted: shared !== null && entry.key === shared,
      accessibilityLabel: `${entry.label}: ${entry.preview}. ${detail}${entry.failureMessage === null ? '' : `. ${entry.failureMessage}`}`,
    };
  });
  // The entries arrive oldest first, so a higher index is newer.
  return rows.sort((a, b) => Number(b.highlighted) - Number(a.highlighted) || b.index - a.index).map(({ index: _index, ...row }) => row);
}

export function queueHeadline(entries: readonly CaptureEntryView[]): string {
  if (entries.length === 0) return 'Nothing is waiting to upload.';
  const counts = { saved: 0, pending: 0, failed: 0 };
  for (const entry of entries) {
    if (entry.state === 'locally-saved') counts.saved += 1;
    else if (entry.state === 'pending-upload') counts.pending += 1;
    else counts.failed += 1;
  }
  const parts = [
    counts.saved > 0 ? `${counts.saved} ${SAVE_STATE_LABELS['locally-saved']}` : null,
    counts.pending > 0 ? `${counts.pending} ${SAVE_STATE_LABELS['pending-upload']}` : null,
    counts.failed > 0 ? `${counts.failed} ${SAVE_STATE_LABELS.failed}` : null,
  ].filter((part): part is string => part !== null);
  return `${plural(entries.length, 'capture', 'captures')} waiting: ${parts.join(', ')}.`;
}

/** Whether "Upload now" does anything: something is waiting that is not failed (a failed capture needs Retry first) and the phone can reach a Hub. */
export const canUploadNow = (entries: readonly CaptureEntryView[], availability: CaptureAvailability): boolean =>
  availability.canUpload && entries.some((entry) => entry.state === 'locally-saved' || entry.state === 'pending-upload');

/** The line shown above the list for `?shared=<key>`: where the share went, or that it is already gone. Null when the route has no shared key. */
export function sharedNotice(entries: readonly CaptureEntryView[], shared: string | null): string | null {
  if (shared === null) return null;
  return entries.some((entry) => entry.key === shared)
    ? 'Saved from the share sheet. It is highlighted below and uploads when the Hub can be reached.'
    : 'That shared capture is no longer waiting: it was already sent to the Hub, or it was discarded.';
}

// ---- Discard: the two-step confirmation ------------------------------------------------------------------------------------------------------------

/** Discard removes a capture and its files for good, so one press only asks (`pendingKey`) and a second, distinct press on the SAME capture confirms. */
export interface DiscardState { readonly pendingKey: string | null }
export const NO_DISCARD: DiscardState = { pendingKey: null };
export const askDiscard = (key: string): DiscardState => ({ pendingKey: key });
export const cancelDiscard = (): DiscardState => NO_DISCARD;
/** The key to discard when [key] is the capture that was asked about, else null (nothing is discarded). */
export const confirmedDiscard = (state: DiscardState, key: string): string | null => (state.pendingKey === key ? key : null);
export const DISCARD_WARNING = 'Discarding removes this capture and its files from this phone. It cannot be undone.';
