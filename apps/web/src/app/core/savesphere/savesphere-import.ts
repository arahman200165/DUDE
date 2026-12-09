import type {
  SaveSphereImportReport, SaveSphereImportRun, SaveSphereImportRunPreview, SaveSphereImportRunState, SaveSphereImportSource,
} from '@dude/contracts/hub';
import { UPLOAD_MAX_SIZE } from './savesphere-upload';
import { formatBytes } from './savesphere-view-model';
import type { StateView } from './savesphere-mail-connections';

/**
 * The pure rules of Settings > SaveSphere > Import and export > Import from another app (32-SS3, Milestone 913; PD-197): the closed list of source kinds, which of them the Hub can run, the file check
 * before an upload, the words and tones of a run's state, the preview, the progress line and the report. No signal and no network: the panel calls the `HubAdminPort` and these only decide what is
 * shown. Every sentence is fixed text. Nothing the archive or the Hub wrote is ever put into a sentence: sample titles and source ids are shown only as DATA in their own list (PD-136), and an unknown
 * closed code from a newer Hub is worded safely, never echoed.
 */

/** Destructive-Action Contract class of a commit: it writes items, collections and tags to the Hub library; no source file or archive is changed. */
export const IMPORT_COMMIT_CONSEQUENCE_CLASS = ['database-write'] as const;
export const IMPORT_COMMIT_ACTION = 'savesphere.import-run-commit';

// ---- The ten source kinds ---------------------------------------------------------------------------------------------------------------------------

export interface ImportSourceKind {
  readonly kind: string;
  readonly label: string;
  /** What the owner picks to upload; `null` for a source that has no file at all. */
  readonly upload: { readonly extensions: readonly string[]; readonly hint: string } | null;
  readonly note: string;
}

/** The closed client-side list (PD-197). The Hub decides which of them it can run (`GET /imports/sources`); the others read "not available yet". */
export const IMPORT_SOURCE_KINDS: readonly ImportSourceKind[] = [
  { kind: 'samsung-notes-pdf', label: 'Samsung Notes', upload: { extensions: ['.pdf', '.zip'], hint: 'A PDF exported from Samsung Notes, or a ZIP of several.' }, note: 'Each PDF becomes a file with its text.' },
  { kind: 'evernote-enex', label: 'Evernote', upload: { extensions: ['.enex', '.zip'], hint: 'An .enex export, or a .zip of several.' }, note: 'Notes, tags and attachments.' },
  { kind: 'onenote', label: 'OneNote', upload: null, note: 'OneNote is read through your Microsoft connection, not from a file.' },
  { kind: 'whatsapp', label: 'WhatsApp', upload: { extensions: ['.txt', '.zip'], hint: 'A chat export (.txt or .zip).' }, note: 'One note per chat; links become bookmarks.' },
  { kind: 'teams', label: 'Microsoft Teams', upload: { extensions: ['.zip', '.json'], hint: 'The personal data export from Microsoft.' }, note: 'Your own chat history.' },
  { kind: 'instagram', label: 'Instagram', upload: { extensions: ['.zip', '.json'], hint: 'The JSON download from Instagram.' }, note: 'Saved posts become bookmarks; conversations between two people become notes.' },
  { kind: 'tiktok', label: 'TikTok', upload: { extensions: ['.zip', '.json'], hint: 'The JSON download from TikTok.' }, note: 'Favorites and likes become bookmarks; short links are resolved in the background.' },
  { kind: 'mbox-eml', label: 'Mail (mbox or eml)', upload: { extensions: ['.mbox', '.eml', '.zip'], hint: 'An .mbox file, an .eml file or a .zip of them.' }, note: 'Messages arrive with their threads.' },
  { kind: 'folder-markdown', label: 'A folder of files or Markdown', upload: { extensions: ['.zip', '.md', '.markdown', '.txt'], hint: 'A .zip of the folder, or one Markdown or text file. On the desktop app you can pick the folder itself.' }, note: 'Folders become collections.' },
  { kind: 'browser-bookmarks', label: 'Browser bookmarks', upload: { extensions: ['.html', '.htm'], hint: 'The bookmarks file your browser exports (HTML).' }, note: 'Folders become collections.' },
];

export interface ImportSourceOption {
  readonly kind: string;
  readonly label: string;
  /** Whether the Hub can run it now. */
  readonly available: boolean;
  /** Whether a file can be uploaded for it (a source without a file is never startable here). */
  readonly startable: boolean;
  readonly status: string;
  readonly hint: string;
  readonly accept: string;
}

/** The ten kinds, each marked available only when the Hub lists it as registered. A kind the Hub lists but the client does not know is not offered (the client list is closed). */
export function buildSourceOptions(registered: readonly Pick<SaveSphereImportSource, 'kind'>[]): readonly ImportSourceOption[] {
  const known = new Set(registered.map((source) => source.kind));
  return IMPORT_SOURCE_KINDS.map((source): ImportSourceOption => {
    const available = known.has(source.kind);
    const startable = available && source.upload !== null;
    return {
      kind: source.kind,
      label: source.label,
      available,
      startable,
      status: !available ? 'Not available yet' : source.upload === null ? 'Needs your Microsoft connection' : 'Available',
      hint: source.upload?.hint ?? source.note,
      accept: source.upload?.extensions.join(',') ?? '',
    };
  });
}

export const NO_SOURCES_MESSAGE = 'This Hub has no importers installed yet. Each one arrives with a later update; the list below shows what is planned.';

// ---- Choosing the file -------------------------------------------------------------------------------------------------------------------------------

export type FileCheck = { readonly ok: true; readonly fileName: string } | { readonly ok: false; readonly message: string };

const lowerExtension = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
};

/** A bare display name for the run: no path, no control characters, at most 255 characters. */
export function safeRunFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = [...base].filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join('').trim();
  return clean.slice(0, 255);
}

/** The check before anything is uploaded: a source that takes a file, a non-empty file of a size the upload accepts, and (when the source names them) one of its extensions. */
export function checkImportFile(kind: string, file: { readonly name: string; readonly size: number } | null): FileCheck {
  const source = IMPORT_SOURCE_KINDS.find((candidate) => candidate.kind === kind);
  if (source === undefined || source.upload === null) return { ok: false, message: 'Choose a source that imports from a file.' };
  if (file === null) return { ok: false, message: 'Choose the file to import.' };
  if (file.size <= 0) return { ok: false, message: 'That file is empty.' };
  if (file.size > UPLOAD_MAX_SIZE) return { ok: false, message: 'That file is too large to upload.' };
  const fileName = safeRunFileName(file.name);
  if (fileName === '') return { ok: false, message: 'That file has no usable name.' };
  if (!source.upload.extensions.includes(lowerExtension(fileName))) return { ok: false, message: `${source.label} expects ${source.upload.extensions.join(', ')}. ${source.upload.hint}` };
  return { ok: true, fileName };
}

// ---- Run state, progress and failures --------------------------------------------------------------------------------------------------------------

const STATE_WORDS: Readonly<Record<SaveSphereImportRunState, StateView>> = {
  staged: { label: 'Reading the archive', tone: 'wait' },
  parsing: { label: 'Reading the archive', tone: 'wait' },
  previewed: { label: 'Ready to review', tone: 'ok' },
  committing: { label: 'Importing', tone: 'wait' },
  committed: { label: 'Imported', tone: 'ok' },
  cancelled: { label: 'Cancelled', tone: 'off' },
  failed: { label: 'Failed', tone: 'bad' },
};

export const runStateView = (state: string): StateView => (STATE_WORDS as Readonly<Record<string, StateView>>)[state] ?? { label: 'Unknown', tone: 'wait' };

/** A run the screen keeps asking about: the Hub is working on it. */
export const isRunBusy = (state: string): boolean => state === 'staged' || state === 'parsing' || state === 'committing';

/** A run that is not finished and may be cancelled. */
export const canCancelRun = (state: string): boolean => state === 'staged' || state === 'parsing' || state === 'previewed' || state === 'committing';

/** Only a previewed run is reviewed and committed. A committing run that stopped (a restart) is queued again by the Hub itself, so there is no resume button. */
export const canReviewRun = (state: string): boolean => state === 'previewed';

export const IMPORT_POLL_MS = 2_000;
export const IMPORT_POLL_MAX_MS = 15_000;
/** The next wait between polls of a busy run: it grows while nothing changes, so a long parse does not hammer the Hub. */
export const nextPollDelay = (previous: number, changed: boolean, base = IMPORT_POLL_MS, max = IMPORT_POLL_MAX_MS): number => (changed ? base : Math.min(max, Math.round(previous * 1.5)));

export const FAILURE_WORDS: Readonly<Record<string, string>> = {
  'archive-refused': 'The archive was refused: it is unsafe or larger than the limits allow.',
  'archive-unreadable': 'The archive could not be read. It may be damaged or not a file of this kind.',
  'source-unsupported': 'This Hub cannot import that kind of file yet.',
  'parse-timeout': 'Reading the archive took too long and was stopped.',
  'parse-out-of-memory': 'The archive is too large to read in one go.',
  'parse-failed': 'The archive could not be read.',
  'too-many-items': 'The archive holds more items than one import allows. Split it and import the parts.',
  'staging-too-large': 'The archive holds more text than one import allows. Split it and import the parts.',
  'staging-lost': 'The Hub lost the staged items. Start the import again.',
  'archive-missing': 'The uploaded archive is no longer on the Hub. Upload it again.',
  interrupted: 'The import was interrupted. Cancel it and start it again; items already written are skipped the second time.',
  'commit-failed': 'The import stopped with an error. Start it again; items already written are skipped the second time.',
};

export const failureWords = (code: string | null): string => (code === null ? '' : FAILURE_WORDS[code] ?? 'The import failed.');

/** The reasons the Hub's routes refuse a request, by closed code. */
export const IMPORT_REFUSAL_WORDS: Readonly<Record<string, string>> = {
  'source-unsupported': 'This Hub cannot import that kind of file yet.',
  'stale-plan': 'What would be imported changed since you reviewed it. Review it again.',
  'import-run-state': 'That run is not in a state that allows this. Refresh the list.',
  conflict: 'That run is not in a state that allows this. Refresh the list.',
  'upload-not-complete': 'The upload did not finish. Upload the file again.',
  'step-up-required': 'Importing needs your password. Nothing was imported.',
  unavailable: 'SaveSphere is not available on this Hub right now.',
  'not-found': 'That import no longer exists.',
  network: 'The Hub could not be reached. Nothing was changed.',
};

export const refusalWords = (code: string, fallback: string): string => IMPORT_REFUSAL_WORDS[code] ?? fallback;

/** One line that says where a run is, in counts only. */
export function runProgressLine(run: SaveSphereImportRun): string {
  const { items } = run.staged;
  switch (run.state) {
    case 'staged':
    case 'parsing':
      return items > 0 ? `${items} items read so far.` : 'Reading the archive. Nothing has been imported.';
    case 'previewed':
      return `${items} items found. Nothing has been imported yet.`;
    case 'committing':
      return `Importing: ${run.commit.done} of ${items} items handled.`;
    case 'committed':
      return `Done: ${run.commit.created} new, ${run.commit.versioned} updated, ${run.commit.unchanged} unchanged, ${run.commit.skipped} skipped, ${run.commit.failed} failed.`;
    case 'cancelled':
      return 'Cancelled. Nothing more will be imported.';
    case 'failed':
      return failureWords(run.error);
    default:
      return '';
  }
}

/** 0 to 100 for a determinate bar while committing, otherwise null (an indeterminate state has no percentage). */
export function runPercent(run: Pick<SaveSphereImportRun, 'state' | 'staged' | 'commit'>): number | null {
  if (run.state !== 'committing' || run.staged.items <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((run.commit.done / run.staged.items) * 100)));
}

export const uploadPercent = (progress: { readonly receivedBytes: number; readonly totalBytes: number } | null): number | null =>
  progress === null || progress.totalBytes <= 0 ? null : Math.max(0, Math.min(100, Math.floor((progress.receivedBytes / progress.totalBytes) * 100)));

/** A run in the list: its source, the file name (data), the time and the state. */
export interface RunRowView {
  readonly id: string;
  readonly source: string;
  readonly fileName: string;
  readonly when: string;
  readonly state: StateView;
  readonly summary: string;
  readonly busy: boolean;
  readonly canReview: boolean;
  readonly canCancel: boolean;
  readonly hasReport: boolean;
}

const whenText = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'unknown time' : date.toLocaleString();
};

export const sourceLabel = (kind: string): string => IMPORT_SOURCE_KINDS.find((source) => source.kind === kind)?.label ?? 'Another source';

export function toRunRow(run: SaveSphereImportRun): RunRowView {
  return {
    id: run.id,
    source: sourceLabel(run.sourceKind),
    fileName: run.fileName ?? '',
    when: whenText(run.createdAt),
    state: runStateView(run.state),
    summary: runProgressLine(run),
    busy: isRunBusy(run.state),
    canReview: canReviewRun(run.state),
    canCancel: canCancelRun(run.state),
    hasReport: run.state === 'committed' || (run.state === 'cancelled' && run.commit.done > 0) || (run.state === 'failed' && run.commit.done > 0),
  };
}

export const sortRuns = (runs: readonly SaveSphereImportRun[]): readonly SaveSphereImportRun[] => [...runs].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));

// ---- Warnings ---------------------------------------------------------------------------------------------------------------------------------------

export const WARNING_WORDS: Readonly<Record<string, string>> = {
  'duplicate-source-id': 'Some items appear twice in the archive; only one of each is kept.',
  'entry-skipped': 'Some files in the archive were skipped.',
  'entry-unreadable': 'Some files in the archive could not be read.',
  'item-invalid': 'Some items were not valid and are left out.',
  'item-too-large': 'Some items are too large for a note and will be stored as files.',
  'attachment-too-large': 'Some attachments are too large and are left out.',
  'attachment-skipped': 'Some attachments were skipped.',
  'too-many-attachments': 'Some items have more attachments than are kept.',
  'title-clipped': 'Some titles were shortened.',
  'tags-clipped': 'Some items have more tags than are kept.',
  'collection-depth': 'Some folders are nested deeper than collections allow and were flattened.',
  'item-failed': 'Some items could not be written.',
  'item-in-trash': 'Some items were in the source\'s trash.',
  // Importer codes (Milestone 914).
  'duplicate-url': 'Some bookmarks appear more than once in the file; only the first of each is kept.',
  'content-refused': 'Some notes were too large or too unusual to convert; they are kept with their title and attachments only.',
  'encrypted-content': 'Some notes had encrypted text, which cannot be read and is left out.',
  'attachment-missing': 'Some notes point at an attachment the export does not contain.',
  // Importer codes (Milestone 915).
  'message-unparseable': 'Some mail messages could not be read and are left out.',
  'message-too-large': 'Some mail messages are larger than the 25 MiB limit and are left out.',
  'message-limit': 'The file holds more messages than one import takes; the rest are left out.',
  'thread-split': 'Some mail threads were too large to hold together and continue in a second note.',
  'date-format-guessed': 'The chat\'s dates could not be told apart (day first or month first); a likely order was used.',
  // Importer codes (Milestone 916).
  'group-thread-skipped': 'Some group conversations were skipped; only conversations between two people are imported.',
  'list-skipped': 'Some lists in the export (favorite collections, shopping) are not imported.',
  'short-link-pending': 'Some TikTok links are short links. They are kept as they are and resolved to the real video address in the background after the import.',
  'short-link-unresolved': 'Some TikTok short links could not be resolved and stay as short links.',
  // Importer codes (Milestone 917).
  'pages-without-text': 'Some PDFs have pages with no text (handwriting or a scan). The pages are kept and marked awaiting text recognition.',
  'pdf-text-unreadable': 'The text of some PDFs could not be read (encrypted or damaged). The files are imported without searchable text.',
};

export const warningWords = (code: string): string => WARNING_WORDS[code] ?? 'Something in the archive needed attention.';

export interface WarningRowView { readonly code: string; readonly text: string; readonly count: number; readonly sourceIds: readonly string[] }

export const toWarningRows = (warnings: readonly { readonly code: string; readonly count: number; readonly sourceIds: readonly string[] }[]): readonly WarningRowView[] =>
  warnings.map((warning) => ({ code: warning.code, text: warningWords(warning.code), count: warning.count, sourceIds: warning.sourceIds }));

// ---- The preview ------------------------------------------------------------------------------------------------------------------------------------

export interface CountRow { readonly key: string; readonly label: string; readonly value: number }

export interface SampleRowView {
  readonly key: string;
  /** Archive text: shown as data in its own list, never in a sentence. */
  readonly title: string;
  readonly typeLabel: string;
  readonly path: string;
  readonly tags: readonly string[];
  readonly flags: readonly string[];
}

export interface ImportPreviewView {
  readonly runId: string;
  readonly digest: string;
  readonly staged: readonly CountRow[];
  readonly plan: readonly CountRow[];
  readonly sample: readonly SampleRowView[];
  readonly sampleNote: string;
  readonly warnings: readonly WarningRowView[];
  readonly empty: boolean;
  readonly nothingYet: string;
}

const TYPE_LABELS: Readonly<Record<string, string>> = { note: 'Note', bookmark: 'Bookmark', file: 'File' };

export function toImportPreviewView(preview: SaveSphereImportRunPreview): ImportPreviewView {
  const { run, plan, types } = preview;
  const total = run.staged.items;
  return {
    runId: run.id,
    digest: preview.digest,
    staged: [
      { key: 'items', label: 'Items found', value: total },
      { key: 'notes', label: 'Notes', value: types.notes },
      { key: 'bookmarks', label: 'Bookmarks', value: types.bookmarks },
      { key: 'files', label: 'Files', value: types.files },
      { key: 'attachments', label: 'Attachments', value: run.staged.attachments },
    ],
    plan: [
      { key: 'create', label: 'New items', value: plan.create },
      { key: 'newVersion', label: 'Items with a changed source (a new version)', value: plan.newVersion },
      { key: 'unchanged', label: 'Already imported and unchanged (skipped)', value: plan.unchanged },
    ],
    sample: preview.sample.map((item): SampleRowView => ({
      key: `${item.ordinal}`,
      title: item.title,
      typeLabel: TYPE_LABELS[item.type] ?? 'Item',
      path: item.collectionPath.join(' / '),
      tags: item.tags,
      flags: [...(item.tooLarge ? ['too large for a note, stored as a file'] : []), ...(item.attachments > 0 ? [`${item.attachments} attachment${item.attachments === 1 ? '' : 's'}`] : []), ...(item.pages === undefined ? [`${formatBytes(item.bodyBytes)} of text`] : [`${item.pages.total} page${item.pages.total === 1 ? '' : 's'}`, ...(item.pages.withoutText > 0 ? [`${item.pages.withoutText} without text (awaiting text recognition)`] : [])])],
    })),
    sampleNote: total > preview.sample.length ? `The first ${preview.sample.length} of ${total} items, in archive order.` : `All ${total} items.`,
    warnings: toWarningRows(run.warnings),
    empty: total === 0,
    nothingYet: 'Nothing has been imported yet. Nothing is searchable, synced or sent to AI until you import.',
  };
}

/** Importing is offered for a previewed run with something to do that the preview still describes (the digest is the one the commit repeats). */
export function canCommitPreview(preview: ImportPreviewView | null, busy: boolean): boolean {
  if (preview === null || busy) return false;
  return !preview.empty && preview.plan[0].value + preview.plan[1].value > 0;
}

// ---- The report -------------------------------------------------------------------------------------------------------------------------------------

export interface ImportReportView {
  readonly headline: string;
  readonly counts: readonly CountRow[];
  readonly warnings: readonly WarningRowView[];
  readonly tooLarge: readonly { readonly sourceId: string; readonly title: string; readonly size: string; readonly reason: string }[];
  readonly failed: readonly { readonly sourceId: string; readonly reason: string }[];
  readonly finished: string;
}

const TOO_LARGE_WORDS: Readonly<Record<string, string>> = { 'source-too-large': 'The text is larger than a note can hold.', 'state-too-large': 'The built note would be larger than a note can hold.' };
const FAILED_WORDS: Readonly<Record<string, string>> = { 'item-failed': 'Could not be written.', 'item-invalid': 'Was not valid.', 'attachment-too-large': 'An attachment was too large.' };

/** The report: counts, closed warnings and the two short lists (identifiers and titles as data). It carries no content. */
export function toImportReportView(report: SaveSphereImportReport): ImportReportView {
  const c = report.counts;
  const headline = report.state === 'committed' ? 'The import is finished.' : report.state === 'cancelled' ? 'The import was cancelled; what was already written stays.' : report.state === 'failed' ? 'The import stopped; what was already written stays.' : 'The import is not finished yet.';
  return {
    headline,
    counts: [
      { key: 'staged', label: 'Items in the archive', value: c.staged },
      { key: 'created', label: 'Created', value: c.created },
      { key: 'versioned', label: 'New versions', value: c.versioned },
      { key: 'unchanged', label: 'Unchanged (skipped)', value: c.unchanged },
      { key: 'skipped', label: 'Skipped', value: c.skipped },
      { key: 'failed', label: 'Failed', value: c.failed },
      { key: 'tooLarge', label: 'Stored as files (too large for a note)', value: c.tooLarge },
      { key: 'attachments', label: 'Attachments', value: c.attachments },
    ],
    warnings: toWarningRows(report.warnings),
    tooLarge: report.tooLarge.map((row) => ({ sourceId: row.sourceId, title: row.title, size: formatBytes(row.bytes), reason: TOO_LARGE_WORDS[row.reason] ?? 'Too large for a note.' })),
    failed: report.failed.map((row) => ({ sourceId: row.sourceId, reason: FAILED_WORDS[row.reason] ?? 'Could not be imported.' })),
    finished: report.finishedAt === null ? 'Not finished' : whenText(report.finishedAt),
  };
}
