import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { HUB_AUDIT_EVENTS } from './audit.js';
import {
  HUB_SAVESPHERE_IMPORT_PATH, HUB_SAVESPHERE_IMPORT_PATHS, SAVESPHERE_IMPORT_ACTION, SAVESPHERE_IMPORT_CONSEQUENCE_CLASS, SAVESPHERE_IMPORT_MAX_RETAINED, SAVESPHERE_IMPORT_MODES,
  SAVESPHERE_IMPORT_REFUSALS, SAVESPHERE_IMPORT_STATUSES, SAVESPHERE_IMPORT_VAULT_CONSEQUENCE_CLASS, SaveSphereImportJob, SaveSphereImportJobParams, SaveSphereImportJobsResponse,
  SaveSphereImportPreview, SaveSphereImportPreviewRequest, SaveSphereImportRequest, saveSphereImportJobPath,
} from './savesphere-import.schema.js';
import { SAVESPHERE_ERROR_REASONS } from './savesphere-notes.schema.js';

const ID = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11';
const SUMMARY = {
  action: SAVESPHERE_IMPORT_ACTION, exportId: ID, createdAt: '2026-12-06T00:00:00.000Z', formatVersion: 1, packageBytes: 10, packageSha256: 'a'.repeat(64), items: 3, notes: 2, files: 1, trashedItems: 0,
  collections: 1, tags: 2, links: 1, attachments: 1, originals: 1, originalBytes: 10, vault: { present: true, items: 2, passphraseRequired: true },
  library: { empty: true, items: 0, collections: 0, tags: 0 }, conflicts: { items: 0, collections: 0, attachments: 0, links: 0 }, modes: { intoEmpty: true, mergeAsCopies: true }, running: false,
};
const JOB = {
  id: ID, status: 'complete', mode: 'into-empty', createdAt: '2026-12-06T00:00:00.000Z', finishedAt: '2026-12-06T00:00:05.000Z', exportId: ID, items: 3, collections: 1, tags: 2, links: 1, attachments: 1,
  originals: 1, includesVault: false, vaultItems: 0, bytes: 1234, error: null,
};

describe('SaveSphere import contract', () => {
  it('names the paths, the action, the consequence classes, the modes and the closed refusal codes', () => {
    expect(HUB_SAVESPHERE_IMPORT_PATH).toBe('/api/v1/savesphere/import');
    expect(HUB_SAVESPHERE_IMPORT_PATHS).toEqual({ preview: '/api/v1/savesphere/import/preview', create: '/api/v1/savesphere/import', jobs: '/api/v1/savesphere/import/jobs' });
    expect(saveSphereImportJobPath('a b')).toBe('/api/v1/savesphere/import/jobs/a%20b');
    expect(SAVESPHERE_IMPORT_ACTION).toBe('savesphere.import');
    expect([...SAVESPHERE_IMPORT_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write']);
    expect([...SAVESPHERE_IMPORT_VAULT_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write', 'secret-management']);
    expect([...SAVESPHERE_IMPORT_MODES]).toEqual(['into-empty', 'merge-as-copies']);
    expect([...SAVESPHERE_IMPORT_STATUSES]).toEqual(['running', 'complete', 'failed']);
    expect(SAVESPHERE_IMPORT_MAX_RETAINED).toBe(25);
    expect(new Set(SAVESPHERE_IMPORT_REFUSALS).size).toBe(SAVESPHERE_IMPORT_REFUSALS.length);
    for (const code of SAVESPHERE_IMPORT_REFUSALS) expect(code).toMatch(/^[a-z-]{1,40}$/);
  });

  it('names the uploaded package by id on the preview and refuses anything else', () => {
    expect(Value.Check(SaveSphereImportPreviewRequest, { uploadId: 'abc_DEF-123' })).toBe(true);
    expect(Value.Check(SaveSphereImportPreviewRequest, {})).toBe(false);
    expect(Value.Check(SaveSphereImportPreviewRequest, { uploadId: '../x' })).toBe(false);
    expect(Value.Check(SaveSphereImportPreviewRequest, { uploadId: 'a'.repeat(65) })).toBe(false);
    expect(Value.Check(SaveSphereImportPreviewRequest, { uploadId: 'a', path: '/tmp/x' })).toBe(false);
  });

  it('needs the confirm token to start, takes the mode, the passphrase and skipVault as bounded fields and refuses unknown fields', () => {
    expect(Value.Check(SaveSphereImportRequest, { uploadId: 'a', confirmToken: 'x'.repeat(43) })).toBe(true);
    expect(Value.Check(SaveSphereImportRequest, { uploadId: 'a', confirmToken: 'x', mode: 'merge-as-copies', exportPassphrase: 'correct horse battery staple' })).toBe(true);
    expect(Value.Check(SaveSphereImportRequest, { uploadId: 'a', confirmToken: 'x', skipVault: true })).toBe(true);
    expect(Value.Check(SaveSphereImportRequest, { uploadId: 'a' })).toBe(false);
    expect(Value.Check(SaveSphereImportRequest, { confirmToken: 'x' })).toBe(false);
    expect(Value.Check(SaveSphereImportRequest, { uploadId: 'a', confirmToken: 'x', mode: 'overwrite' })).toBe(false);
    expect(Value.Check(SaveSphereImportRequest, { uploadId: 'a', confirmToken: 'x', exportPassphrase: '' })).toBe(false);
    expect(Value.Check(SaveSphereImportRequest, { uploadId: 'a', confirmToken: 'x', exportPassphrase: 'p'.repeat(1025) })).toBe(false);
    expect(Value.Check(SaveSphereImportRequest, { uploadId: 'a', confirmToken: 'x', skipVault: 'yes' })).toBe(false);
    expect(Value.Check(SaveSphereImportRequest, { uploadId: 'a', confirmToken: 'x', path: '/tmp/in' })).toBe(false);
  });

  it('describes the preview, the job and the list', () => {
    expect(Value.Check(SaveSphereImportPreview, { confirmToken: 't', expiresAt: '2026-12-06T00:01:00.000Z', consequenceClass: ['database-write'], summary: SUMMARY })).toBe(true);
    expect(Value.Check(SaveSphereImportPreview, { confirmToken: 't', expiresAt: 'x', consequenceClass: [], summary: { ...SUMMARY, items: -1 } })).toBe(false);
    expect(Value.Check(SaveSphereImportPreview, { confirmToken: 't', expiresAt: 'x', consequenceClass: [], summary: { ...SUMMARY, packageSha256: 'ABC' } })).toBe(false);
    expect(Value.Check(SaveSphereImportJob, JOB)).toBe(true);
    expect(Value.Check(SaveSphereImportJob, { ...JOB, status: 'running', finishedAt: null, exportId: null })).toBe(true);
    expect(Value.Check(SaveSphereImportJob, { ...JOB, status: 'failed', error: 'part-damaged' })).toBe(true);
    expect(Value.Check(SaveSphereImportJob, { ...JOB, mode: 'overwrite' })).toBe(false);
    expect(Value.Check(SaveSphereImportJob, { ...JOB, status: 'paused' })).toBe(false);
    expect(Value.Check(SaveSphereImportJob, { ...JOB, id: '../x' })).toBe(false);
    expect(Value.Check(SaveSphereImportJobsResponse, { jobs: [JOB], retainLimit: 25 })).toBe(true);
    expect(Value.Check(SaveSphereImportJobsResponse, { jobs: [JOB] })).toBe(false);
    expect(Value.Check(SaveSphereImportJobParams, { id: 'abc_DEF-123' })).toBe(true);
    expect(Value.Check(SaveSphereImportJobParams, { id: '../etc/passwd' })).toBe(false);
  });

  it('adds the two closed audit events and the three closed reasons', () => {
    for (const event of ['import-completed', 'import-refused']) expect(HUB_AUDIT_EVENTS).toContain(`savesphere.${event}`);
    for (const reason of ['import-refused', 'library-not-empty', 'import-in-progress']) expect(SAVESPHERE_ERROR_REASONS).toContain(reason);
  });
});
