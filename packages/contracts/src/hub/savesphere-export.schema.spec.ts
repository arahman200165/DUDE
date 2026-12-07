import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { HUB_AUDIT_EVENTS } from './audit.js';
import {
  HUB_SAVESPHERE_EXPORT_PATH, HUB_SAVESPHERE_EXPORT_PATHS, SAVESPHERE_EXPORT_ACTION, SAVESPHERE_EXPORT_CONSEQUENCE_CLASS, SAVESPHERE_EXPORT_MAX_RETAINED, SAVESPHERE_EXPORT_PASSPHRASE_MAX,
  SAVESPHERE_EXPORT_PASSPHRASE_MIN, SAVESPHERE_EXPORT_RETENTION_DAYS, SAVESPHERE_EXPORT_STATUSES, SAVESPHERE_EXPORT_VAULT_CONSEQUENCE_CLASS, SaveSphereExportDeleteResponse, SaveSphereExportJob,
  SaveSphereExportJobParams, SaveSphereExportJobsResponse, SaveSphereExportPreview, SaveSphereExportPreviewRequest, SaveSphereExportRequest, saveSphereExportDownloadPath,
  saveSphereExportJobPath,
} from './savesphere-export.schema.js';
import { SAVESPHERE_ERROR_REASONS } from './savesphere-notes.schema.js';

const ID = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11';
const SUMMARY = {
  action: SAVESPHERE_EXPORT_ACTION, includeVault: false, items: 3, notes: 2, files: 1, trashedItems: 0, collections: 1, tags: 2, links: 1, attachments: 1, originals: 1, originalBytes: 10, estimatedBytes: 100,
  vault: { state: 'none', items: 0, trashed: 0, unlocked: false, included: 0 }, running: false, retained: 0, retainLimit: SAVESPHERE_EXPORT_MAX_RETAINED,
};
const JOB = {
  id: ID, status: 'complete', createdAt: '2026-12-06T00:00:00.000Z', finishedAt: '2026-12-06T00:00:05.000Z', expiresAt: '2026-12-13T00:00:00.000Z', includesVault: false, items: 3, collections: 1, tags: 2, links: 1,
  attachments: 1, parts: 9, vaultItems: 0, bytes: 1234, sha256: 'a'.repeat(64), fileName: 'dude-savesphere-export.tar.gz', error: null,
};

describe('SaveSphere export contract', () => {
  it('names the paths, the action, the consequence classes and the limits', () => {
    expect(HUB_SAVESPHERE_EXPORT_PATH).toBe('/api/v1/savesphere/export');
    expect(HUB_SAVESPHERE_EXPORT_PATHS).toEqual({ preview: '/api/v1/savesphere/export/preview', create: '/api/v1/savesphere/export', jobs: '/api/v1/savesphere/export/jobs' });
    expect(saveSphereExportJobPath('a b')).toBe('/api/v1/savesphere/export/jobs/a%20b');
    expect(saveSphereExportDownloadPath(ID)).toBe(`/api/v1/savesphere/export/jobs/${ID}/download`);
    expect(SAVESPHERE_EXPORT_ACTION).toBe('savesphere.export');
    expect([...SAVESPHERE_EXPORT_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write']);
    expect([...SAVESPHERE_EXPORT_VAULT_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write', 'secret-management']);
    expect([SAVESPHERE_EXPORT_MAX_RETAINED, SAVESPHERE_EXPORT_RETENTION_DAYS, SAVESPHERE_EXPORT_PASSPHRASE_MIN, SAVESPHERE_EXPORT_PASSPHRASE_MAX]).toEqual([5, 7, 12, 256]);
    expect([...SAVESPHERE_EXPORT_STATUSES]).toEqual(['running', 'complete', 'failed']);
  });

  it('takes an optional vault choice on the preview and refuses anything else', () => {
    expect(Value.Check(SaveSphereExportPreviewRequest, {})).toBe(true);
    expect(Value.Check(SaveSphereExportPreviewRequest, { includeVault: true })).toBe(true);
    expect(Value.Check(SaveSphereExportPreviewRequest, { includeVault: 'yes' })).toBe(false);
    expect(Value.Check(SaveSphereExportPreviewRequest, { includeVault: true, exportPassphrase: 'x' })).toBe(false);
  });

  it('needs the confirm token to start, takes the passphrase only as a bounded string and refuses unknown fields', () => {
    expect(Value.Check(SaveSphereExportRequest, { confirmToken: 'x'.repeat(43) })).toBe(true);
    expect(Value.Check(SaveSphereExportRequest, { confirmToken: 'x', includeVault: true, exportPassphrase: 'correct horse battery staple' })).toBe(true);
    expect(Value.Check(SaveSphereExportRequest, {})).toBe(false);
    expect(Value.Check(SaveSphereExportRequest, { confirmToken: '' })).toBe(false);
    expect(Value.Check(SaveSphereExportRequest, { confirmToken: 'x', exportPassphrase: '' })).toBe(false);
    expect(Value.Check(SaveSphereExportRequest, { confirmToken: 'x', exportPassphrase: 'p'.repeat(1025) })).toBe(false);
    expect(Value.Check(SaveSphereExportRequest, { confirmToken: 'x', exportPassphrase: 7 })).toBe(false);
    expect(Value.Check(SaveSphereExportRequest, { confirmToken: 'x', path: '/tmp/out' })).toBe(false);
  });

  it('describes the preview, the job, the list and the delete result', () => {
    expect(Value.Check(SaveSphereExportPreview, { confirmToken: 't', expiresAt: '2026-12-06T00:01:00.000Z', consequenceClass: ['database-write'], summary: SUMMARY })).toBe(true);
    expect(Value.Check(SaveSphereExportPreview, { confirmToken: 't', expiresAt: 'x', consequenceClass: [], summary: { ...SUMMARY, items: -1 } })).toBe(false);
    expect(Value.Check(SaveSphereExportJob, JOB)).toBe(true);
    expect(Value.Check(SaveSphereExportJob, { ...JOB, status: 'running', finishedAt: null, sha256: null, fileName: null })).toBe(true);
    expect(Value.Check(SaveSphereExportJob, { ...JOB, status: 'failed', error: 'blob-missing', sha256: null, fileName: null })).toBe(true);
    expect(Value.Check(SaveSphereExportJob, { ...JOB, status: 'paused' })).toBe(false);
    expect(Value.Check(SaveSphereExportJob, { ...JOB, sha256: 'ABC' })).toBe(false);
    expect(Value.Check(SaveSphereExportJob, { ...JOB, id: '../x' })).toBe(false);
    expect(Value.Check(SaveSphereExportJobsResponse, { jobs: [JOB], retainLimit: 5 })).toBe(true);
    expect(Value.Check(SaveSphereExportJobsResponse, { jobs: [JOB] })).toBe(false);
    expect(Value.Check(SaveSphereExportDeleteResponse, { deleted: true, bytesFreed: 12 })).toBe(true);
    expect(Value.Check(SaveSphereExportJobParams, { id: 'abc_DEF-123' })).toBe(true);
    expect(Value.Check(SaveSphereExportJobParams, { id: '../etc/passwd' })).toBe(false);
    expect(Value.Check(SaveSphereExportJobParams, { id: 'a'.repeat(65) })).toBe(false);
  });

  it('adds the three closed audit events and the four closed reasons', () => {
    for (const event of ['export-created', 'export-vault-included', 'export-deleted']) expect(HUB_AUDIT_EVENTS).toContain(`savesphere.${event}`);
    for (const reason of ['export-in-progress', 'export-limit', 'passphrase-required', 'weak-passphrase']) expect(SAVESPHERE_ERROR_REASONS).toContain(reason);
  });
});
