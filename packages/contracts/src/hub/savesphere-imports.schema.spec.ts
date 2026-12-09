import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import {
  HUB_SAVESPHERE_IMPORTS_GRAPH_PATH, HUB_SAVESPHERE_IMPORTS_PATH, HUB_SAVESPHERE_IMPORTS_PATHS, SAVESPHERE_IMPORT_COMMIT_BATCH_MAX, SAVESPHERE_IMPORT_GRAPH_PAUSES, SAVESPHERE_IMPORT_GRAPH_PHASES, SAVESPHERE_IMPORT_KIND_PATTERN, SAVESPHERE_IMPORT_RUN_FAILURES, SAVESPHERE_IMPORT_RUN_STATES,
  SAVESPHERE_IMPORT_WARNING_CODE_PATTERN, SaveSphereImportCommitRequest, SaveSphereImportGraphFetchRequest, SaveSphereImportGraphStartRequest, SaveSphereImportReport, SaveSphereImportSourcesResponse, SaveSphereImportRun, SaveSphereImportRunPreview, SaveSphereImportStageRequest,
  saveSphereImportRunCancelPath, saveSphereImportRunCommitPath, saveSphereImportRunFetchPath, saveSphereImportRunPath, saveSphereImportRunPreviewPath, saveSphereImportRunReportPath,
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

describe('the Microsoft Graph sources of the import framework (32-SS3, Milestone 918)', () => {
  const graph = {
    phase: 'listed', account: 'work', includeInk: false, listed: { notebooks: 1, sections: 3, pages: 40, chat: false }, fetched: 0, remaining: 40, failed: 0, unchanged: 0, requests: 6,
    estimate: { requests: 120, minutes: 1 }, paused: null, backoffUntil: null,
  };

  it('names the two routes and keeps the closed phase and pause lists', () => {
    expect(HUB_SAVESPHERE_IMPORTS_GRAPH_PATH).toBe('/api/v1/savesphere/imports/graph');
    expect(saveSphereImportRunFetchPath('a b')).toBe('/api/v1/savesphere/imports/a%20b/fetch');
    expect([...SAVESPHERE_IMPORT_GRAPH_PHASES]).toEqual(['listing', 'listed', 'fetching', 'fetched']);
    expect([...SAVESPHERE_IMPORT_GRAPH_PAUSES]).toEqual(['reauthorize-needed', 'admin-consent-required', 'client-rejected', 'secret-unreadable', 'unavailable']);
    for (const code of ['graph-connection-missing', 'graph-chat-not-found', 'graph-denied', 'graph-fetch-failed']) expect(SAVESPHERE_IMPORT_RUN_FAILURES).toContain(code);
  });

  it('accepts a run with a Graph status and refuses an unknown phase, pause or field in it', () => {
    expect(Value.Check(SaveSphereImportRun, { ...run, state: 'previewed', archiveSha256: null, graph })).toBe(true);
    expect(Value.Check(SaveSphereImportRun, { ...run, graph: { ...graph, paused: 'reauthorize-needed', backoffUntil: '2026-12-09T00:00:00.000Z' } })).toBe(true);
    expect(Value.Check(SaveSphereImportRun, { ...run, graph: { ...graph, estimate: { requests: null, minutes: null } } })).toBe(true);
    expect(Value.Check(SaveSphereImportRun, { ...run, graph: { ...graph, phase: 'downloading' } })).toBe(false);
    expect(Value.Check(SaveSphereImportRun, { ...run, graph: { ...graph, paused: 'Microsoft said no' } })).toBe(false);
    expect(Value.Check(SaveSphereImportRun, { ...run, graph: { ...graph, token: 'x' } })).toBe(false);
    expect(Value.Check(SaveSphereImportRun, { ...run, state: 'failed', error: 'graph-chat-not-found' })).toBe(true);
  });

  it('lists a Graph source with accepts graph, and refuses an unknown way to start', () => {
    expect(Value.Check(SaveSphereImportSourcesResponse, { sources: [{ kind: 'onenote', label: 'OneNote', accepts: ['graph'] }, { kind: 'teams', label: 'Microsoft Teams', accepts: ['zip', 'file', 'graph'] }] })).toBe(true);
    expect(Value.Check(SaveSphereImportSourcesResponse, { sources: [{ kind: 'onenote', label: 'OneNote', accepts: ['ftp'] }] })).toBe(false);
  });

  it('accepts the start and fetch bodies and refuses malformed ones', () => {
    expect(Value.Check(SaveSphereImportGraphStartRequest, { connectionId: 'abc_123-X', sourceKind: 'onenote' })).toBe(true);
    expect(Value.Check(SaveSphereImportGraphStartRequest, { connectionId: 'abc', sourceKind: 'teams', includeInk: true })).toBe(true);
    expect(Value.Check(SaveSphereImportGraphStartRequest, { connectionId: 'abc', sourceKind: 'evernote' })).toBe(false);
    expect(Value.Check(SaveSphereImportGraphStartRequest, { connectionId: 'a b', sourceKind: 'onenote' })).toBe(false);
    expect(Value.Check(SaveSphereImportGraphStartRequest, { connectionId: 'abc', sourceKind: 'onenote', accessToken: 'x' })).toBe(false);
    expect(Value.Check(SaveSphereImportGraphFetchRequest, { digest: 'a'.repeat(64) })).toBe(true);
    expect(Value.Check(SaveSphereImportGraphFetchRequest, { digest: 'a'.repeat(64), finishNow: true })).toBe(true);
    expect(Value.Check(SaveSphereImportGraphFetchRequest, { digest: 'A'.repeat(64) })).toBe(false);
    expect(Value.Check(SaveSphereImportGraphFetchRequest, { digest: 'a'.repeat(64), finishNow: 'yes' })).toBe(false);
  });
});
