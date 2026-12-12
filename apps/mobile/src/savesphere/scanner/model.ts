/**
 * The pure rules of the Android document scanner (32-SS4, Milestone 981, PD-228): what the native module answers, when the scan buttons show, what each destination is called and why a scan can fail
 * in words. The native module (`dude-devtools-scanner`, `scanner-native.ts`) wraps the ML Kit document scanner of Google Play services; this file has no native call, so a node spec runs it all.
 *
 * Failures are calm, fixed sentences: a path, a URI or a library message is never shown or logged.
 */

/** Where a scan was started: the capture screen (a new item only) or the open note's toolbar (a new item, or pages in that note). */
export type ScanOrigin = { readonly kind: 'capture' } | { readonly kind: 'note'; readonly itemId: string };

export type ScanStatus = 'ok' | 'cancelled' | 'unavailable' | 'failed';
export interface ScanAnswer {
  readonly status: ScanStatus;
  /** A stable word when the status is not `ok` or `cancelled` (`play-services-<n>`, `too-large`, `copy-failed`, ...); never user data. */
  readonly reason: string | null;
  /** The scan's private directory name (32 lower-case hex digits) when `ok`. */
  readonly scanId: string | null;
  /** Absolute paths of the JPEG pages, in order. */
  readonly pages: readonly string[];
  /** Absolute path of the PDF of the whole scan. */
  readonly pdf: string | null;
}

/** The page limit asked of the scanner (the native side clamps it to 1..20 as well). */
export const SCAN_PAGE_LIMIT = 20;
export const SCAN_DIRECTORY = 'savesphere-scan';
const SCAN_ID = /^[0-9a-f]{32}$/;

export const SCAN_NO_PLAY_SERVICES_LINE = 'Document scanning needs Google Play services on this device.';
export const SCAN_NOT_IN_BUILD_LINE = 'Document scanning is not part of this build of the app.';
export const SCAN_FIRST_USE_HINT = "The first scan downloads Google's scanner module through Google Play services, so it needs a network connection once. After that, scanning works offline.";
export const SCAN_DISCLOSURE = "The scanner and its screen come from Google Play services. DUDE-DevTools asks for no camera permission for it and sends nothing to Google; the scan stays on this phone until you save it.";

// ---- Availability ----------------------------------------------------------------------------------------------------------------------------------

/** `checking` until the native module answered; `no-module` when this build has none (Expo Go, a build made before the module existed); `unavailable` carries the native reason word. */
export type ScanAvailability =
  | { readonly state: 'checking' }
  | { readonly state: 'available' }
  | { readonly state: 'no-module' }
  | { readonly state: 'unavailable'; readonly reason: string };

export const CHECKING: ScanAvailability = { state: 'checking' };

/** The state from the native answer: anything but a clean `{available: true}` is `unavailable` (a thrown error or a malformed answer included), so a broken scanner can never show a button. */
export function availabilityOf(answer: unknown): ScanAvailability {
  if (typeof answer !== 'object' || answer === null) return { state: 'unavailable', reason: 'scanner-failed' };
  const { available, reason } = answer as { available?: unknown; reason?: unknown };
  if (available === true) return { state: 'available' };
  return { state: 'unavailable', reason: typeof reason === 'string' && reason !== '' ? reason.slice(0, 64) : 'scanner-failed' };
}

/**
 * Whether the scan buttons show and what the settings line says. The buttons are visible ONLY when the scanner is available: while the answer is pending, without Play services and without the
 * module they are hidden (PD-228). The settings line explains the two hidden cases and says nothing when scanning works or the answer is still pending.
 */
export function scanControls(availability: ScanAvailability): { readonly showButtons: boolean; readonly settingsLine: string | null } {
  switch (availability.state) {
    case 'available': return { showButtons: true, settingsLine: null };
    case 'checking': return { showButtons: false, settingsLine: null };
    case 'no-module': return { showButtons: false, settingsLine: SCAN_NOT_IN_BUILD_LINE };
    case 'unavailable': return { showButtons: false, settingsLine: SCAN_NO_PLAY_SERVICES_LINE };
  }
}

// ---- The native answer -------------------------------------------------------------------------------------------------------------------------------

const STATUSES: readonly string[] = ['ok', 'cancelled', 'unavailable', 'failed'];
const isAbsolutePath = (value: unknown): value is string => typeof value === 'string' && value.startsWith('/') && value.length <= 1024 && !value.includes('\0') && !value.split('/').includes('..');

/** The native answer checked: a malformed one is a `failed` scan (nothing is trusted), an `ok` one without pages or a PDF too, and a path outside `<scanId>/` is dropped. */
export function parseScanAnswer(raw: unknown): ScanAnswer {
  const failed = (reason: string): ScanAnswer => ({ status: 'failed', reason, scanId: null, pages: [], pdf: null });
  if (typeof raw !== 'object' || raw === null) return failed('no-result');
  const { status, reason, scanId, pages, pdf } = raw as Record<string, unknown>;
  if (typeof status !== 'string' || !STATUSES.includes(status)) return failed('no-result');
  const word = typeof reason === 'string' && reason !== '' ? reason.slice(0, 64) : null;
  if (status !== 'ok') return { status: status as ScanStatus, reason: word, scanId: null, pages: [], pdf: null };
  if (typeof scanId !== 'string' || !SCAN_ID.test(scanId)) return failed('no-result');
  const inScan = (path: string): boolean => path.includes(`/${SCAN_DIRECTORY}/${scanId}/`);
  const pagePaths = Array.isArray(pages) ? pages.filter(isAbsolutePath).filter(inScan).slice(0, SCAN_PAGE_LIMIT) : [];
  const pdfPath = isAbsolutePath(pdf) && inScan(pdf) ? pdf : null;
  if (pagePaths.length === 0 && pdfPath === null) return failed('no-result');
  return { status: 'ok', reason: null, scanId, pages: pagePaths, pdf: pdfPath };
}

/** The calm sentence for a scan that did not produce pages, or null for `ok` and for a cancelled scan (which does nothing and says nothing). */
export function scanProblem(answer: ScanAnswer): string | null {
  switch (answer.status) {
    case 'ok':
    case 'cancelled': return null;
    case 'unavailable': return answer.reason?.startsWith('mlkit') === true || answer.reason === 'scanner-failed'
      ? `The scanner could not start. If this is the first scan, it needs a network connection once to download Google's scanner. Try again when you are online.`
      : SCAN_NO_PLAY_SERVICES_LINE;
    case 'failed':
      if (answer.reason === 'too-large') return 'That scan is too large to keep (over 50 MiB a page or 64 MiB as a PDF). Scan fewer pages, or one at a time.';
      if (answer.reason === 'copy-failed') return 'The scan could not be saved on this phone. Check its free space and scan again.';
      if (answer.reason === 'busy') return 'A scan is already open.';
      return 'The scanner did not return a result. Try again.';
  }
}

// ---- The destination sheet ---------------------------------------------------------------------------------------------------------------------------

export type ScanDestinationId = 'new-pdf' | 'note-pages';
export interface ScanDestinationOption {
  readonly id: ScanDestinationId;
  readonly label: string;
  readonly detail: string;
  readonly enabled: boolean;
}
export interface ScanSheetPlan {
  readonly preview: string;
  readonly options: readonly ScanDestinationOption[];
}

export const pageCountText = (count: number): string => (count === 1 ? '1 page' : `${count} pages`);

/**
 * The two destinations (PD-228): **New PDF item** (the scan's PDF goes through the file capture queue, so it works offline and lands in the inbox) and, only when the scan started from a note,
 * **Add to this note** (each page becomes an image attachment and an `image` node at the cursor). A destination whose input the scan lacks is listed but disabled with the reason, never hidden
 * silently; "Add to this note" does not exist for a scan started from the capture screen.
 */
export function planScanSheet(origin: ScanOrigin, answer: ScanAnswer): ScanSheetPlan {
  const pages = answer.pages.length;
  const options: ScanDestinationOption[] = [{
    id: 'new-pdf',
    label: 'New PDF item',
    detail: answer.pdf === null ? 'This scan has no PDF.' : 'Saves the whole scan as one PDF in your inbox. It uploads when your Hub can be reached, even if you are offline now.',
    enabled: answer.pdf !== null,
  }];
  if (origin.kind === 'note') {
    options.push({
      id: 'note-pages',
      label: 'Add to this note',
      detail: pages === 0 ? 'This scan has no pages.' : `Puts ${pageCountText(pages)} in this note as pictures at the cursor. Offline, they show as pending and finish uploading later.`,
      enabled: pages > 0,
    });
  }
  return { preview: pages === 0 ? 'Scan finished.' : `${pageCountText(pages)} scanned.`, options };
}

// ---- The sheet's state ---------------------------------------------------------------------------------------------------------------------------------

/** `ready` (the first-use hint and Scan), `scanning` (Google's screen is open), `choose` (a scan waits for its destination), `saving`, `done` and `problem` (calm message; the scan is kept when there is one). */
export type SheetState =
  | { readonly step: 'closed' }
  | { readonly step: 'ready'; readonly message: string | null }
  | { readonly step: 'scanning' }
  | { readonly step: 'choose'; readonly answer: ScanAnswer; readonly message: string | null }
  | { readonly step: 'saving'; readonly answer: ScanAnswer; readonly destination: ScanDestinationId }
  | { readonly step: 'done'; readonly message: string };

export type SheetEvent =
  | { readonly type: 'open' }
  | { readonly type: 'scan-started' }
  | { readonly type: 'scan-finished'; readonly answer: ScanAnswer }
  | { readonly type: 'save-started'; readonly destination: ScanDestinationId }
  | { readonly type: 'save-failed'; readonly message: string }
  | { readonly type: 'saved'; readonly message: string }
  | { readonly type: 'close' };

export const CLOSED: SheetState = { step: 'closed' };

/** A completed scan is never dropped by an event: it leaves `choose` only through a save that succeeded (`saved`) or the owner's explicit close (the caller then discards its files). */
export function reduceSheet(state: SheetState, event: SheetEvent): SheetState {
  switch (event.type) {
    case 'open': return state.step === 'closed' || state.step === 'done' ? { step: 'ready', message: null } : state;
    case 'scan-started': return state.step === 'ready' ? { step: 'scanning' } : state;
    case 'scan-finished': {
      if (state.step !== 'scanning') return state;
      if (event.answer.status === 'ok') return { step: 'choose', answer: event.answer, message: null };
      if (event.answer.status === 'cancelled') return { step: 'ready', message: null };
      return { step: 'ready', message: scanProblem(event.answer) };
    }
    case 'save-started': return state.step === 'choose' ? { step: 'saving', answer: state.answer, destination: event.destination } : state;
    case 'save-failed': return state.step === 'saving' ? { step: 'choose', answer: state.answer, message: event.message } : state;
    case 'saved': return state.step === 'saving' ? { step: 'done', message: event.message } : state;
    case 'close': return state.step === 'scanning' || state.step === 'saving' ? state : CLOSED;
  }
}
