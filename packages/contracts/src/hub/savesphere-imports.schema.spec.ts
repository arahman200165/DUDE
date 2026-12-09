import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import {
  HUB_SAVESPHERE_IMPORTS_PATH, HUB_SAVESPHERE_IMPORTS_PATHS, SAVESPHERE_IMPORT_COMMIT_BATCH_MAX, SAVESPHERE_IMPORT_KIND_PATTERN, SAVESPHERE_IMPORT_RUN_FAILURES, SAVESPHERE_IMPORT_RUN_STATES,
  SAVESPHERE_IMPORT_WARNING_CODE_PATTERN, SaveSphereImportCommitRequest, SaveSphereImportReport, SaveSphereImportRun, SaveSphereImportRunPreview, SaveSphereImportStageRequest,
  saveSphereImportRunCancelPath, saveSphereImportRunCommitPath, saveSphereImportRunPath, saveSphereImportRunPreviewPath, saveSphereImportRunReportPath,
} from './savesphere-imports.schema.js';

const ID = '0192f0f4-7b7a-7a3e-8e1a-000000000001';
const run = {
  id: ID, sourceKind: 'test-source', state: 'previewed', fileName: 'export.zip', archiveBytes: 10, archiveSha256: 'a'.repeat(64), createdAt: '2026-12-09T00:00:00.000Z', updatedAt: '2026-12-09T00:00:00.000Z', finishedAt: null,
  staged: { items: 2, attachments: 0, bytes: 5 }, commit: { done: 0, created: 0, versioned: 0, unchanged: 0, skipped: 0, failed: 0, tooLarge: 0 }, warnings: [{ code: 'entry-skipped', count: 1, sourceIds: ['a.md'] }],
  collectionId: null, reportItemId: null, error: null,
};

describe('the import framework contract (32-SS3, Milestone 912)', () => {
  it('names its paths under the imports path and builds the per-run paths with the id encoded', () => {
    expect(HUB_SAVESPHERE_IMPORTS_PATH).toBe('/api/v1/savesphere/imports');
    expect(HUB_SAVESPHERE_IMPORTS_PATHS).toEqual({ runs: '/api/v1/savesphere/imports', sources: '/api/v1/savesphere/imports/sources' });
    expect(saveSphereImportRunPath('a b')).toBe('/api/v1/savesphere/imports/a%20b');
    expect(saveSphereImportRunPreviewPath('x')).toBe('/api/v1/savesphere/imports/x/preview');
    expect(saveSphereImportRunCommitPath('x')).toBe('/api/v1/savesphere/imports/x/commit');
    expect(saveSphereImportRunCancelPath('x')).toBe('/api/v1/savesphere/imports/x/cancel');
    expect(saveSphereImportRunReportPath('x')).toBe('/api/v1/savesphere/imports/x/report');
  });

  it('keeps the closed lists and the PD-197 batch ceiling', () => {
    expect([...SAVESPHERE_IMPORT_RUN_STATES]).toEqual(['staged', 'parsing', 'previewed', 'committing', 'committed', 'cancelled', 'failed']);
    expect(SAVESPHERE_IMPORT_RUN_FAILURES).toContain('archive-refused');
    expect(SAVESPHERE_IMPORT_COMMIT_BATCH_MAX).toBe(500);
    expect(new RegExp(SAVESPHERE_IMPORT_KIND_PATTERN).test('evernote')).toBe(true);
    expect(new RegExp(SAVESPHERE_IMPORT_KIND_PATTERN).test('Evernote')).toBe(false);
    expect(new RegExp(SAVESPHERE_IMPORT_WARNING_CODE_PATTERN).test('item-too-large')).toBe(true);
    expect(new RegExp(SAVESPHERE_IMPORT_WARNING_CODE_PATTERN).test('Has Space')).toBe(false);
  });

  it('accepts a run and refuses an unknown field, a state or an error code outside the closed lists', () => {
    expect(Value.Check(SaveSphereImportRun, run)).toBe(true);
    expect(Value.Check(SaveSphereImportRun, { ...run, state: 'failed', error: 'archive-refused' })).toBe(true);
    expect(Value.Check(SaveSphereImportRun, { ...run, extra: 1 })).toBe(false);
    expect(Value.Check(SaveSphereImportRun, { ...run, state: 'done' })).toBe(false);
    expect(Value.Check(SaveSphereImportRun, { ...run, error: 'The file /etc/passwd was not found' })).toBe(false);
    expect(Value.Check(SaveSphereImportRun, { ...run, warnings: [{ code: 'Not A Code', count: 1, sourceIds: [] }] })).toBe(false);
    expect(Value.Check(SaveSphereImportRun, { ...run, warnings: [{ code: 'ok-code', count: 1, sourceIds: ['1', '2', '3', '4', '5', '6'] }] })).toBe(false);
  });

  it('accepts the stage and commit bodies and refuses malformed ones', () => {
    expect(Value.Check(SaveSphereImportStageRequest, { uploadId: 'abc_123-X', sourceKind: 'evernote' })).toBe(true);
    expect(Value.Check(SaveSphereImportStageRequest, { uploadId: 'abc', sourceKind: 'evernote', fileName: 'x.enex' })).toBe(true);
    expect(Value.Check(SaveSphereImportStageRequest, { uploadId: 'a b', sourceKind: 'evernote' })).toBe(false);
    expect(Value.Check(SaveSphereImportStageRequest, { uploadId: 'abc', sourceKind: 'E' })).toBe(false);
    expect(Value.Check(SaveSphereImportStageRequest, { uploadId: 'abc', sourceKind: 'evernote', path: '/x' })).toBe(false);
    expect(Value.Check(SaveSphereImportCommitRequest, { digest: 'f'.repeat(64) })).toBe(true);
    expect(Value.Check(SaveSphereImportCommitRequest, { digest: 'F'.repeat(64) })).toBe(false);
    expect(Value.Check(SaveSphereImportCommitRequest, {})).toBe(false);
  });

  it('shapes the preview and the report', () => {
    const preview = {
      run, sample: [{ ordinal: 0, sourceId: 'a.md', type: 'note', title: 'A', tags: [], collectionPath: [], bodyBytes: 3, attachments: 0, tooLarge: false }],
      plan: { create: 1, newVersion: 0, unchanged: 0 }, types: { notes: 1, bookmarks: 0, files: 0 }, digest: 'b'.repeat(64),
    };
    expect(Value.Check(SaveSphereImportRunPreview, preview)).toBe(true);
    expect(Value.Check(SaveSphereImportRunPreview, { ...preview, sample: Array.from({ length: 21 }, () => preview.sample[0]) })).toBe(false);
    const report = {
      runId: ID, sourceKind: 'test-source', state: 'committed', createdAt: run.createdAt, finishedAt: run.updatedAt, collectionId: ID, reportItemId: ID,
      counts: { staged: 1, created: 1, versioned: 0, unchanged: 0, skipped: 0, failed: 0, tooLarge: 1, attachments: 0 }, warnings: [],
      tooLarge: [{ sourceId: 'a.md', title: 'A', bytes: 3_000_000, reason: 'source-too-large' }], failed: [{ sourceId: 'b.md', reason: 'item-failed' }],
    };
    expect(Value.Check(SaveSphereImportReport, report)).toBe(true);
    expect(Value.Check(SaveSphereImportReport, { ...report, tooLarge: [{ ...report.tooLarge[0], reason: 'because' }] })).toBe(false);
  });
});
