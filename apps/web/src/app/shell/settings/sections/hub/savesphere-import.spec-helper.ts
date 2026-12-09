import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { dudeImportJob, dudeImportPreview, exportJob, exportPreview, importReport, importRun, runPreview } from '../../../../core/savesphere/savesphere-import.spec-helper';
import { fakeHubAdmin } from '../../../hub/fake-hub-admin.spec-helper';
import { SAVESPHERE_POLL_MS } from './savesphere-poll';

export { byId, allById } from './savesphere-mail-panels.spec-helper';
export { settle } from '../../../hub/fake-hub-admin.spec-helper';

/** A File the way a browser hands one to a file input. */
export const aFile = (name = 'notes.enex', bytes = 'abc'): File => new File([bytes], name, { type: 'application/octet-stream' });

/** Puts a file into an `<input type=file>` and fires `change`, as choosing it in the picker does. */
export function chooseFile(input: HTMLInputElement, file: File | null): void {
  Object.defineProperty(input, 'files', { value: file === null ? [] : [file], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/** A Hub admin whose import and export methods are vi.fn with plausible defaults; `extra` overrides any of them. Polling runs every few milliseconds. */
export function provideImportAdmin(extra: Record<string, unknown> = {}) {
  const admin = Object.assign(fakeHubAdmin(), {
    listImportSources: vi.fn(async () => ({ sources: [{ kind: 'evernote-enex', label: 'Evernote', accepts: ['file' as const, 'zip' as const] }, { kind: 'folder-markdown', label: 'Folder', accepts: ['zip' as const] }] })),
    uploadImportArchive: vi.fn(async (_file: File, options?: { onSession?: (id: string) => void; onProgress?: (p: { receivedBytes: number; totalBytes: number }) => void }) => {
      options?.onSession?.('up_1');
      options?.onProgress?.({ receivedBytes: 3, totalBytes: 3 });
      return { uploadId: 'up_1' };
    }),
    stageImportRun: vi.fn(async () => importRun({ state: 'staged', staged: { items: 0, attachments: 0, bytes: 0 } })),
    listImportRuns: vi.fn(async () => ({ runs: [] as ReturnType<typeof importRun>[] })),
    getImportRun: vi.fn(async () => importRun()),
    previewImportRun: vi.fn(async () => runPreview()),
    commitImportRun: vi.fn(async () => importRun({ state: 'committing', commit: { done: 0, created: 0, versioned: 0, unchanged: 0, skipped: 0, failed: 0, tooLarge: 0 } })),
    cancelImportRun: vi.fn(async () => importRun({ state: 'cancelled' })),
    getImportReport: vi.fn(async () => importReport()),
    previewDudeExport: vi.fn(async () => exportPreview()),
    startDudeExport: vi.fn(async () => exportJob({ id: 'exp_2', status: 'running', finishedAt: null, sha256: null, fileName: null })),
    listDudeExports: vi.fn(async () => ({ jobs: [exportJob()], retainLimit: 5 })),
    getDudeExport: vi.fn(async () => exportJob()),
    deleteDudeExport: vi.fn(async () => ({ deleted: true, bytesFreed: 9 })),
    previewDudeImport: vi.fn(async () => dudeImportPreview()),
    startDudeImport: vi.fn(async () => dudeImportJob()),
    listDudeImports: vi.fn(async () => ({ jobs: [dudeImportJob({ status: 'complete', finishedAt: '2026-12-09T10:00:00.000Z' })], retainLimit: 25 })),
    getDudeImport: vi.fn(async () => dudeImportJob({ status: 'complete' })),
    ...extra,
  });
  TestBed.configureTestingModule({ providers: [{ provide: HUB_ADMIN, useValue: admin }, { provide: SAVESPHERE_POLL_MS, useValue: 5 }] });
  return admin;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
