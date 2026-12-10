import type { CaptureBlockReason, CaptureQueueState, CaptureStatus } from '@dude-devtools/contracts';
import type { QuickCaptureRecent, QuickCaptureSaved, QuickCaptureSubmitRequest } from './quick-capture-contract';

/**
 * The pure rules of the quick-capture page (32-SS3, Milestone 901 part B, PD-188): what a typed box means (a link or a note), what is sent, how a save state is worded (PD-164), what a
 * key does, which banners show and what the window's appearance attributes are. No DOM and no `electron`, so the page, the specs and the sandboxed bundle share them. Types only come
 * from `@dude-devtools/contracts` (the page bundle must not pull the contracts runtime in beyond what it uses).
 */

/** The remark and note ceilings (`CAPTURE_DRAFT_REMARK_MAX`, `CAPTURE_DRAFT_TEXT_MAX_CHARS`, `CAPTURE_DRAFT_URL_MAX` in `@dude-devtools/contracts`; pinned equal by the spec). */
export const QUICK_REMARK_MAX = 4000;
export const QUICK_TEXT_MAX = 256 * 1024;
export const QUICK_URL_MAX = 8192;

// ---- Input ---------------------------------------------------------------------------------------------------------------------------------------

export type QuickInputKind = 'empty' | 'url' | 'text';

/** One http or https address with no credentials, the same test the Agent's parser applies (`isCaptureUrl`), so a link the page sends is never refused for its shape. */
export function isHttpUrl(value: string): boolean {
  if (value.length === 0 || value.length > QUICK_URL_MAX) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
  } catch { return false; }
}

/**
 * The box holds a LINK only when, trimmed, it is a single http(s) address (no whitespace inside); anything else, including a sentence that contains a link, is a note.
 * A link becomes a bookmark, a note becomes text.
 */
export function classifyInput(raw: string): QuickInputKind {
  const value = raw.trim();
  if (value === '') return 'empty';
  return !/\s/.test(value) && isHttpUrl(value) ? 'url' : 'text';
}

export type QuickDraft = QuickCaptureSubmitRequest['draft'];

export interface QuickPayloadInput { readonly text: string; readonly remark: string; readonly fileCount: number }

export type QuickPayloadResult =
  | { readonly ok: true; readonly draft: QuickDraft }
  | { readonly ok: false; readonly reason: 'empty' | 'text-too-long' | 'remark-too-long'; readonly message: string };

/**
 * The draft `submit` sends. A link goes as `url` (trimmed), a note as `text` exactly as typed (only blank-only text is dropped), the remark trimmed and omitted when blank. Nothing
 * to save (no text, no link and no files) is `empty`; a remark alone with no files is also empty (a remark annotates a capture, it is not one).
 */
export function buildDraft(input: QuickPayloadInput): QuickPayloadResult {
  const kind = classifyInput(input.text);
  const remark = input.remark.trim();
  if (kind === 'empty' && input.fileCount === 0) return { ok: false, reason: 'empty', message: 'Nothing to save yet. Type a note, paste a link or attach a file.' };
  if (input.text.length > QUICK_TEXT_MAX) return { ok: false, reason: 'text-too-long', message: 'That note is too long to capture (256 KiB at most).' };
  if (remark.length > QUICK_REMARK_MAX) return { ok: false, reason: 'remark-too-long', message: 'The remark is too long (4000 characters at most).' };
  const draft: { text?: string; url?: string; remark?: string } = {};
  if (kind === 'url') draft.url = input.text.trim();
  else if (kind === 'text') draft.text = input.text;
  if (remark !== '') draft.remark = remark;
  return { ok: true, draft };
}

/** `Use clipboard text` fills an empty box and otherwise adds the text on a new line, so nothing the owner typed is lost. */
export function applyClipboard(current: string, clipboard: string): string {
  return current.trim() === '' ? clipboard : `${current.replace(/\s+$/, '')}\n${clipboard}`;
}

/** A file size for the attachment list (`512 B`, `1.5 KB`, `12 MB`); binary units, one decimal only below 10. */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${Math.round(size)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = size / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value < 10 ? (Math.round(value * 10) / 10).toString() : Math.round(value).toString()} ${units[unit]}`;
}

/** Text dropped onto the window (a link dragged from a browser, selected text): appended like the clipboard text. */
export function applyDroppedText(current: string, dropped: string): string {
  const value = dropped.trim();
  return value === '' ? current : applyClipboard(current, value);
}

// ---- Save states (PD-164) ------------------------------------------------------------------------------------------------------------------------

const STATE_LABELS: Readonly<Record<CaptureQueueState, string>> = {
  'locally-saved': 'Locally saved',
  'pending-upload': 'Pending upload',
  'saved-to-hub': 'Saved to Hub',
  failed: 'Failed',
};

/** The closed PD-164 vocabulary as a label. An unknown value (a newer Agent) reads as `Pending upload`, never as saved. */
export function stateLabel(state: CaptureQueueState): string {
  return STATE_LABELS[state] ?? 'Pending upload';
}

/** Which tone the state's badge takes (a theme token class name suffix; colour is never the only cue because the label is always shown). */
export function stateTone(state: CaptureQueueState): 'success' | 'error' | 'busy' | 'info' {
  switch (state) {
    case 'saved-to-hub': return 'success';
    case 'failed': return 'error';
    case 'pending-upload': return 'busy';
    default: return 'info';
  }
}

const ERROR_SENTENCES: Readonly<Record<string, string>> = {
  refused: 'The Hub refused this capture.',
  'too-large': 'A file is too large for the Hub.',
  'gave-up': 'Uploading kept failing.',
  'staged-file-missing': 'A staged file is missing from this device.',
};

/** A sentence for a failed entry's closed error code (never the raw code, never a path). */
export function failureSentence(errorCode: string | null): string {
  return (errorCode !== null ? ERROR_SENTENCES[errorCode] : undefined) ?? 'This capture could not be uploaded.';
}

/** The immediate acknowledgement after a save: the local ack time and, when it is not uploading yet, why. */
export function ackSentence(saved: QuickCaptureSaved): string {
  const base = saved.fileCount > 0 ? `Locally saved with ${saved.fileCount} ${saved.fileCount === 1 ? 'file' : 'files'}` : 'Locally saved';
  const time = Number.isFinite(saved.ackMs) ? ` in ${Math.max(0, Math.round(saved.ackMs))} ms` : '';
  return `${base}${time}.${saved.message !== null && saved.message !== '' ? ` ${saved.message}` : ''}`;
}

/** The queue line: counts of what is not yet in the Hub, or `null` when there is nothing to say. */
export function queueSummary(status: CaptureStatus | null): string | null {
  if (status === null) return null;
  const { locallySaved, pendingUpload, failed } = status.counts;
  const waiting = locallySaved + pendingUpload;
  const parts: string[] = [];
  if (waiting > 0) parts.push(`${waiting} waiting to upload`);
  if (failed > 0) parts.push(`${failed} failed`);
  return parts.length > 0 ? parts.join(', ') : null;
}

// ---- Recent captures ------------------------------------------------------------------------------------------------------------------------------

export interface QuickRecentRow {
  readonly key: string;
  readonly title: string;
  readonly state: CaptureQueueState;
  readonly stateLabel: string;
  readonly tone: ReturnType<typeof stateTone>;
  readonly canRetry: boolean;
  /** Present for a failed entry only. */
  readonly detail: string | null;
}

const trimTo = (value: string, max: number): string => (value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`);

/** What a recent capture is called: its title, else its text or link preview, else its files; the first line only. */
export function recentTitle(entry: Pick<QuickCaptureRecent, 'title' | 'textPreview' | 'url' | 'fileCount'>): string {
  const first = (entry.title ?? entry.textPreview ?? '').split(/\r?\n/).find((line) => line.trim() !== '')?.trim();
  if (first) return trimTo(first, 80);
  if (entry.url) return trimTo(entry.url, 80);
  if (entry.fileCount > 0) return entry.fileCount === 1 ? '1 file' : `${entry.fileCount} files`;
  return 'Capture';
}

/** The newest `limit` captures as rows, in the order given (the Agent lists newest first). */
export function recentRows(entries: readonly QuickCaptureRecent[], limit = 5): QuickRecentRow[] {
  return entries.slice(0, limit).map((entry) => ({
    key: entry.key,
    title: recentTitle(entry),
    state: entry.state,
    stateLabel: stateLabel(entry.state),
    tone: stateTone(entry.state),
    canRetry: entry.state === 'failed',
    detail: entry.state === 'failed' ? failureSentence(entry.errorCode) : null,
  }));
}

// ---- Banners -------------------------------------------------------------------------------------------------------------------------------------

export interface QuickBanner { readonly id: 'hotkey' | 'blocked'; readonly tone: 'warning' | 'info'; readonly text: string }

const BLOCK_FALLBACK: Readonly<Record<CaptureBlockReason, string>> = {
  'not-enrolled': 'This device is not connected to a Hub. Captures are kept here until it is.',
  'category-off': 'SaveSphere is not enabled on this device. Captures are kept here; turn it on in Settings to send them.',
  paused: 'Sync is paused on this device. Captures are kept here until it resumes.',
  offline: 'The Hub is not reachable. Captures are kept here and upload when it is back.',
  'device-refused': 'The Hub is not accepting this device. Captures are kept here; reconnect the device to send them.',
  'hub-unavailable': 'The Hub cannot take captures right now. They are kept here and upload when it can.',
};

/**
 * The banners above the box: the global shortcut did not register (another app owns it), and the reason captures are waiting (SaveSphere not enabled, no Hub, offline...). The
 * Agent's own sentence wins; a closed fallback covers an older Agent. Nothing here ever says a capture is lost: it is kept on this device.
 */
export function bannersFor(status: CaptureStatus | null, hotkeyProblem: boolean): QuickBanner[] {
  const banners: QuickBanner[] = [];
  if (hotkeyProblem) banners.push({ id: 'hotkey', tone: 'warning', text: 'The global shortcut could not be registered; another app may be using it. Open Quick capture from the tray, or choose another shortcut in Settings.' });
  if (status?.blockedBy) banners.push({ id: 'blocked', tone: 'info', text: status.message && status.message !== '' ? status.message : BLOCK_FALLBACK[status.blockedBy] ?? 'Captures are kept on this device until they can upload.' });
  return banners;
}

// ---- Keys ----------------------------------------------------------------------------------------------------------------------------------------

export interface QuickKeyEvent { readonly key: string; readonly shiftKey: boolean; readonly ctrlKey: boolean; readonly metaKey: boolean; readonly altKey: boolean; readonly isComposing: boolean }
export type QuickKeyAction = 'submit' | 'hide' | 'newline' | 'none';

/**
 * What a key does in the text boxes. Enter saves; Shift+Enter keeps the browser's newline (the multiline box only); Esc hides the window; an IME composition and every other
 * chord is left alone. Ctrl or Cmd with Enter also saves, so the remark box and the note box behave alike.
 */
export function keyAction(event: QuickKeyEvent, multiline: boolean): QuickKeyAction {
  if (event.isComposing) return 'none';
  if (event.key === 'Escape') return 'hide';
  if (event.key !== 'Enter' || event.altKey) return 'none';
  if (event.shiftKey) return multiline ? 'newline' : 'none';
  return 'submit';
}

// ---- Appearance ----------------------------------------------------------------------------------------------------------------------------------

export interface QuickMedia { readonly prefersLight: boolean; readonly prefersMoreContrast: boolean }

/**
 * The `data-*` attributes the generated theme CSS selects on (`theme.generated.css`: `data-theme` and `data-contrast`). Main keeps Electron's `nativeTheme.themeSource` equal to the
 * app's resolved dark or light mode, so `prefers-color-scheme` here IS the app's theme; `prefers-contrast: more` follows the OS high-contrast setting. Dark is the default.
 */
export function appearanceAttributes(media: QuickMedia): Readonly<Record<'data-theme' | 'data-contrast', string>> {
  return { 'data-theme': media.prefersLight ? 'light' : 'dark', 'data-contrast': media.prefersMoreContrast ? 'high' : 'standard' };
}
