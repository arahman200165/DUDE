import type { DesktopFolderImportPreview, DesktopFolderImportStarted } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { formatBytes } from './savesphere-view-model';

/**
 * The pure rules of "Import a folder" on the desktop (32-SS3, Milestone 913; PD-197 step 1): what the review of a picked folder says and what each closed code from the main process means. No signal, no
 * bridge. Every sentence is fixed text; the folder name and the sample paths are shown as DATA in their own elements, never inside a sentence, and nothing from a file is ever involved (the review carries
 * counts and relative paths only). The action is READ-ONLY on the folder; its class is `remote-write` (it sends the files to the Hub, where they only become a run to review).
 */
export const FOLDER_IMPORT_ACTION = 'savesphere.import-folder';
export const FOLDER_IMPORT_CONSEQUENCE_CLASS = ['remote-write'] as const;
/** The Hub's token lives 60 seconds; the screen counts from the review's arrival so clock skew cannot matter. */
export const FOLDER_REVIEW_TTL_MS = 60_000;

export const FOLDER_ERROR_WORDS: Readonly<Record<string, string>> = {
  'bad-request': 'That request was not valid.',
  forbidden: 'That folder was not picked with the folder picker. Pick it again.',
  'folder-unreadable': 'The folder could not be read.',
  empty: 'The folder has no files that can be imported.',
  'confirmation-required': 'The review expired or was already used. Review the folder again.',
  busy: 'A folder import is already running.',
  'owner-not-signed-in': 'Sign in as the Hub owner on this desktop first (Settings, Devices). Nothing was sent.',
  'owner-session-expired': 'The owner session expired. Sign in as the Hub owner again. Nothing was sent.',
  'not-enrolled': 'This desktop is not connected to a Hub. Nothing was sent.',
  'hub-refused': 'The Hub did not accept the archive. This Hub may not have a folder importer yet.',
  'hub-unreachable': 'The Hub could not be reached. Nothing was imported.',
  'archive-failed': 'The archive could not be built. Nothing was sent.',
  unavailable: 'Folder import is not available right now.',
};

export const folderErrorWords = (code: string): string => FOLDER_ERROR_WORDS[code] ?? 'The folder could not be imported. Nothing was changed.';

export interface FolderReviewView {
  readonly folderName: string;
  readonly summary: string;
  readonly detail: string;
  readonly skipped: string | null;
  readonly samples: readonly string[];
  readonly truncated: string | null;
  readonly nothingSent: string;
}

export function toFolderReviewView(preview: DesktopFolderImportPreview): FolderReviewView {
  const skipped = preview.skippedTooLarge + preview.skippedOther;
  return {
    folderName: preview.folderName,
    summary: `${preview.files} file${preview.files === 1 ? '' : 's'}, ${formatBytes(preview.bytes)}, of which ${preview.noteFiles} Markdown or text.`,
    detail: 'The files are zipped into a temporary archive, sent to your Hub and read there. The folder itself is never changed, moved or deleted.',
    skipped: skipped === 0 ? null : `${skipped} left out: ${preview.skippedTooLarge} larger than 32 MiB, ${preview.skippedOther} links, hidden tool folders (.git, node_modules), unreadable or too deep.`,
    samples: preview.samples,
    truncated: preview.truncated ? 'The folder is larger than one import allows, so only the first files are included. Import the rest as a second folder.' : null,
    nothingSent: 'Nothing has been sent yet.',
  };
}

export const folderStagedWords = (result: DesktopFolderImportStarted): string =>
  `Sent ${result.files} file${result.files === 1 ? '' : 's'}${result.skipped > 0 ? ` (${result.skipped} left out)` : ''}. The Hub is reading them. Nothing is imported until you review and import it: open your Hub in a browser, then Settings, SaveSphere, Import and export.`;

/** Whether Import is offered for this review: it must still be fresh (its token is bound to the minute it arrived). */
export const folderReviewFresh = (arrivedAt: number, now: number): boolean => now - arrivedAt < FOLDER_REVIEW_TTL_MS;
