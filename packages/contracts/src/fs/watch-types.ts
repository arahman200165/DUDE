/**
 * Watched Folders & Change Timeline shapes (Phase 29 items 10 and 13, Milestone 534), shared by the
 * main-process watch service, the renderer mirror, and the tool.
 */

export type ChangeKind = 'created' | 'modified' | 'deleted' | 'renamed' | 'gap' | 'dude';

export interface ChangeEvent {
  readonly seq: number;
  readonly at: string;
  readonly kind: ChangeKind;
  /** Posix path relative to the watched folder ('' for folder-level events such as a gap). */
  readonly path: string;
  readonly from?: string;
  readonly size?: number;
  readonly sizeDelta?: number;
  readonly isDir?: boolean;
  /** SHA-256 of captured content before/after the change (content capture on). */
  readonly before?: string;
  readonly after?: string;
  /** DUDE-DevTools's own batch operation that caused the change (never notified). */
  readonly planId?: string;
  readonly count?: number;
  readonly message?: string;
}

export interface WatchedFolder {
  readonly id: string;
  readonly path: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly notify: boolean;
  readonly captureContent: boolean;
  /** Extra excluded names/globs on top of the default excludes. */
  readonly exclude: readonly string[];
  readonly addedAt: string;
  /** Capture to SaveSphere (32-SS3, Milestone 910, PD-194). Absent means off. */
  readonly capture?: FolderCaptureSettings;
  /** Main-owned (never taken from the renderer): when the files already in the folder were listed as `baseline` after capture was turned on. Absent: not listed yet. */
  readonly captureBaselineAt?: string;
  /** Main-owned: when the last complete reconcile scan of the folder finished. */
  readonly captureLastScanAt?: string;
}

/** Limits of the Capture to SaveSphere settings (PD-194): the per-file size limit defaults to 1 GiB. */
export const CAPTURE_DEFAULT_MAX_FILE_BYTES = 1024 * 1024 * 1024;
export const CAPTURE_MIN_MAX_FILE_BYTES = 1024;
/** The staging copy (Device Agent) bounds a file at this size; a larger limit would only produce refusals. */
export const CAPTURE_MAX_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024;
export const CAPTURE_GLOBS_MAX = 50;
export const CAPTURE_GLOB_MAX_LENGTH = 256;

/**
 * Per-folder **Capture to SaveSphere** mode (PD-194). New and modified files become captures through the Agent's capture queue: `.md` files become notes (text), every other file a file
 * item, and a change to a captured file is a new version of the same item. `include` empty means every file; `exclude` always wins. Sources are never moved, renamed or deleted.
 */
export interface FolderCaptureSettings {
  readonly enabled: boolean;
  /** Globs a file's folder-relative posix path must match (empty: all files). Bare names (no `/`) match at any depth. */
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  /** Files over this many bytes are skipped (and journaled), never partially read. */
  readonly maxFileBytes: number;
}

export const DEFAULT_FOLDER_CAPTURE_SETTINGS: FolderCaptureSettings = { enabled: false, include: [], exclude: [], maxFileBytes: CAPTURE_DEFAULT_MAX_FILE_BYTES };

/** What the folder's capture engine is doing right now. `unavailable`: the folder is not granted, or the Device Agent is not running. */
export type FolderCapturePhase = 'off' | 'idle' | 'baseline' | 'scanning' | 'importing' | 'unavailable';

/** Counts and last-run facts of one capture-enabled folder (no paths, no content). `lastError` is one closed code. */
export interface FolderCaptureStatus {
  readonly folderId: string;
  readonly enabled: boolean;
  /** True when this device is a Work device (PD-193): every capture of the folder carries the source `work`. */
  readonly workLabel: boolean;
  readonly phase: FolderCapturePhase;
  /** Journal rows by outcome. */
  readonly captured: number;
  readonly newVersions: number;
  readonly skipped: number;
  readonly failed: number;
  readonly gone: number;
  /** Files that existed when capture was turned on and were not imported (see `previewExisting`). */
  readonly existingNotImported: number;
  /** Changes seen and waiting to settle or to be sent. */
  readonly pending: number;
  readonly lastScanAt: string | null;
  readonly lastError: string | null;
  /** Progress of a running scan or import (`total` is null while unknown). */
  readonly progress: { readonly done: number; readonly total: number | null } | null;
}

/** The answer of `previewExisting`: what importing the files that were already there would do. Nothing was sent. */
export interface CaptureExistingPreview {
  readonly folderId: string;
  /** Single-use, 60 seconds, bound to this window and to what was counted. Pass it to `importExisting`. */
  readonly token: string;
  readonly expiresAt: string;
  readonly files: number;
  readonly bytes: number;
  readonly noteFiles: number;
  /** Files over the size limit, links and files that cannot be read: they would be skipped. */
  readonly skippedTooLarge: number;
  readonly skippedOther: number;
  /** Up to ten folder-relative paths. */
  readonly samples: readonly string[];
  /** True when the folder was too large to count completely. */
  readonly truncated: boolean;
  /** The class of what a confirmed import does: it writes to the Hub, never to the file system. */
  readonly consequence: 'remote-write';
}

export interface CaptureImportResult {
  readonly folderId: string;
  readonly submitted: number;
  readonly skipped: number;
  readonly failed: number;
}

/** Offered when the first capture folder is added (PD-194): the desktop's start-at-login setting, so changes made while DUDE-DevTools is closed are caught up at the next sign-in. */
export interface StartAtLoginSuggestion {
  /** Whether the app can register for sign-in at all (a packaged build; false in development). */
  readonly supported: boolean;
  readonly enabled: boolean;
  /** True when a capture folder exists and the setting is off: the Settings UI should offer to turn it on. */
  readonly suggest: boolean;
}

export interface WatchedFolderStatus extends WatchedFolder {
  readonly capture?: FolderCaptureSettings;
  readonly captureStatus?: FolderCaptureStatus;
  readonly active: boolean;
  readonly available: boolean;
  readonly events: number;
  readonly lastEventAt?: string;
  readonly contentBytes: number;
  readonly error?: string;
}

export interface FolderWatchSettings {
  readonly enabled: boolean;
  /** Minimum minutes between notifications for one folder. */
  readonly notifyEveryMinutes: number;
}

export interface FolderWatchState {
  readonly settings: FolderWatchSettings;
  readonly folders: readonly WatchedFolderStatus[];
}

export interface TimelineQuery {
  readonly folderId: string;
  readonly kinds?: readonly ChangeKind[];
  readonly text?: string;
  readonly limit?: number;
  readonly beforeSeq?: number;
}
