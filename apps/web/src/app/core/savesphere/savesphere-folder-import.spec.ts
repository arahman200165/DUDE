import { describe, expect, it } from 'vitest';
import type { DesktopFolderImportPreview } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { FOLDER_ERROR_WORDS, FOLDER_IMPORT_CONSEQUENCE_CLASS, FOLDER_REVIEW_TTL_MS, folderErrorWords, folderReviewFresh, folderStagedWords, toFolderReviewView } from './savesphere-folder-import';

const preview = (over: Partial<DesktopFolderImportPreview> = {}): DesktopFolderImportPreview => ({
  token: 't', expiresAt: '2026-12-09T10:01:00Z', folderName: 'My <vault>', files: 12, bytes: 4096, noteFiles: 10, skippedTooLarge: 1, skippedOther: 2, truncated: false, samples: ['a.md', 'sub/b.md'], consequence: 'remote-write', ...over,
});

describe('folder review', () => {
  it('words counts, the read-only promise and what was left out; the folder name stays data', () => {
    const view = toFolderReviewView(preview());
    expect(view.summary).toBe('12 files, 4.0 KiB, of which 10 Markdown or text.');
    expect(view.detail).toContain('never changed, moved or deleted');
    expect(view.skipped).toContain('3 left out');
    expect(view.folderName).toBe('My <vault>');
    expect(view.summary + view.detail + (view.skipped ?? '')).not.toContain('vault');
    expect(view.nothingSent).toBe('Nothing has been sent yet.');
    expect(view.truncated).toBeNull();
    expect(toFolderReviewView(preview({ skippedTooLarge: 0, skippedOther: 0, truncated: true, files: 1 }))).toMatchObject({ skipped: null, summary: '1 file, 4.0 KiB, of which 10 Markdown or text.' });
    expect(toFolderReviewView(preview({ truncated: true })).truncated).toContain('larger than one import allows');
  });
  it('declares the class and the one-minute freshness', () => {
    expect([...FOLDER_IMPORT_CONSEQUENCE_CLASS]).toEqual(['remote-write']);
    expect(folderReviewFresh(1000, 1000 + FOLDER_REVIEW_TTL_MS - 1)).toBe(true);
    expect(folderReviewFresh(1000, 1000 + FOLDER_REVIEW_TTL_MS)).toBe(false);
  });
  it('words every closed code of the main process and never an unknown text', () => {
    for (const code of ['bad-request', 'forbidden', 'folder-unreadable', 'empty', 'confirmation-required', 'busy', 'owner-not-signed-in', 'owner-session-expired', 'not-enrolled', 'hub-refused', 'hub-unreachable', 'archive-failed', 'unavailable']) {
      expect(FOLDER_ERROR_WORDS[code], code).toBeTruthy();
    }
    expect(folderErrorWords('C:\\secret path')).toBe('The folder could not be imported. Nothing was changed.');
  });
  it('says the folder was sent but not imported', () => {
    expect(folderStagedWords({ runId: 'r', sourceKind: 'folder-markdown', state: 'staged', files: 3, bytes: 9, skipped: 2 })).toContain('Nothing is imported until you review');
    expect(folderStagedWords({ runId: 'r', sourceKind: 'folder-markdown', state: 'staged', files: 1, bytes: 9, skipped: 0 })).toContain('Sent 1 file.');
  });
});
