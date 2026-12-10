import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { IMPORT_COMMIT_CONSEQUENCE_CLASS } from '../../../../core/savesphere/savesphere-import';
import { importRun } from '../../../../core/savesphere/savesphere-import.spec-helper';
import { SaveSphereDudeExportPanel } from './savesphere-dude-export-panel';
import { SaveSphereDudeImportPanel } from './savesphere-dude-import-panel';
import { SaveSphereImportPanel } from './savesphere-import-panel';
import { aFile, byId, chooseFile, provideImportAdmin, settle } from './savesphere-import.spec-helper';

/**
 * Destructive-Action Contract for the SaveSphere import and export screens (32-SS3, Milestone 913). Importing writes items into the library (`database-write`; an import of a DUDE-DevTools package also writes
 * files); building an export writes a package on the Hub (`filesystem-write`). Each is two steps: the review sends nothing that changes anything, the one explicit button does, once, with the single-use
 * token or digest of that review. The password step-up itself is the Hub's and the adapter's (see the adapter spec).
 */
type Fx = { whenStable(): Promise<unknown>; detectChanges(): void };
const click = async (fixture: Fx, el: HTMLElement, id: string): Promise<void> => { (byId(el, id) as HTMLButtonElement).click(); await settle(fixture); };
const previewed = importRun({ state: 'previewed' });

async function importSetup() {
  const admin = provideImportAdmin({ stageImportRun: vi.fn(async () => previewed), getImportRun: vi.fn(async () => previewed) });
  const fixture = TestBed.createComponent(SaveSphereImportPanel);
  const el = fixture.nativeElement as HTMLElement;
  await settle(fixture);
  (byId(el, 'import-kind-evernote-enex') as HTMLInputElement).click();
  await settle(fixture);
  chooseFile(byId(el, 'import-file') as HTMLInputElement, aFile());
  await settle(fixture);
  return { fixture, el, admin };
}

describe('Import commit confirmation boundary', () => {
  it('declares its consequence class', () => {
    expect([...IMPORT_COMMIT_CONSEQUENCE_CLASS]).toEqual(['database-write']);
  });

  it('opening the page, choosing a source and a file, uploading, staging and reviewing never commit', async () => {
    const { fixture, el, admin } = await importSetup();
    expect(admin.commitImportRun).not.toHaveBeenCalled();
    await click(fixture, el, 'import-start');
    await settle(fixture);
    expect(admin.stageImportRun).toHaveBeenCalledTimes(1);
    expect(admin.previewImportRun).toHaveBeenCalled();
    expect(admin.commitImportRun).not.toHaveBeenCalled();
    expect(byId(el, 'import-preview-nothing')?.textContent).toContain('Nothing has been imported yet');
  });

  it('Cancel from the review never commits', async () => {
    const { fixture, el, admin } = await importSetup();
    await click(fixture, el, 'import-start');
    await settle(fixture);
    await click(fixture, el, 'import-cancel');
    expect(admin.commitImportRun).not.toHaveBeenCalled();
    expect(admin.cancelImportRun).toHaveBeenCalledTimes(1);
  });

  it('only the Import button in the review commits, once, with the digest of that review', async () => {
    const { fixture, el, admin } = await importSetup();
    await click(fixture, el, 'import-start');
    await settle(fixture);
    const commit = byId(el, 'import-commit') as HTMLButtonElement;
    commit.click();
    commit.click();
    await settle(fixture);
    expect(admin.commitImportRun).toHaveBeenCalledTimes(1);
    expect(admin.commitImportRun).toHaveBeenCalledWith('run_1', 'd'.repeat(64));
  });

  it('a refused commit leaves the review unspent and imports nothing more', async () => {
    const { HubAdminError } = await import('../../../../core/hub/hub-admin.port');
    TestBed.resetTestingModule();
    const admin = provideImportAdmin({
      stageImportRun: vi.fn(async () => previewed),
      getImportRun: vi.fn(async () => previewed),
      commitImportRun: vi.fn(async () => { throw new HubAdminError('step-up-required', 'cancelled'); }),
    });
    const fixture = TestBed.createComponent(SaveSphereImportPanel);
    const el = fixture.nativeElement as HTMLElement;
    await settle(fixture);
    (byId(el, 'import-kind-evernote-enex') as HTMLInputElement).click();
    await settle(fixture);
    chooseFile(byId(el, 'import-file') as HTMLInputElement, aFile());
    await settle(fixture);
    await click(fixture, el, 'import-start');
    await settle(fixture);
    await click(fixture, el, 'import-commit');
    expect(admin.commitImportRun).toHaveBeenCalledTimes(1);
    expect(byId(el, 'import-error')?.textContent).toContain('Nothing was imported');
  });
});

describe('DUDE-DevTools export start confirmation boundary', () => {
  async function exportSetup() {
    TestBed.resetTestingModule();
    const admin = provideImportAdmin();
    const fixture = TestBed.createComponent(SaveSphereDudeExportPanel);
    await settle(fixture);
    return { fixture, el: fixture.nativeElement as HTMLElement, admin };
  }
  it('rendering and Review never start an export; only Build the package does, once, with the preview token', async () => {
    const { fixture, el, admin } = await exportSetup();
    expect(admin.startDudeExport).not.toHaveBeenCalled();
    await click(fixture, el, 'dude-export-review');
    expect(admin.previewDudeExport).toHaveBeenCalledTimes(1);
    expect(admin.startDudeExport).not.toHaveBeenCalled();
    const start = byId(el, 'dude-export-start') as HTMLButtonElement;
    start.click();
    start.click();
    await settle(fixture);
    expect(admin.startDudeExport).toHaveBeenCalledTimes(1);
    expect(admin.startDudeExport).toHaveBeenCalledWith({ confirmToken: 'ctok' });
  });
  it('deleting a package previews first and calls the Hub only from its explicit button', async () => {
    const { fixture, el, admin } = await exportSetup();
    await click(fixture, el, 'dude-export-delete');
    expect(admin.deleteDudeExport).not.toHaveBeenCalled();
    await click(fixture, el, 'dude-export-delete-apply');
    expect(admin.deleteDudeExport).toHaveBeenCalledTimes(1);
  });
});

describe('DUDE-DevTools import start confirmation boundary', () => {
  it('choosing, uploading and verifying a package never start an import; only Start does, once, with the preview token', async () => {
    TestBed.resetTestingModule();
    const admin = provideImportAdmin();
    const fixture = TestBed.createComponent(SaveSphereDudeImportPanel);
    const el = fixture.nativeElement as HTMLElement;
    await settle(fixture);
    chooseFile(byId(el, 'dude-import-file') as HTMLInputElement, aFile('export.tar.gz'));
    await settle(fixture);
    await click(fixture, el, 'dude-import-review');
    expect(admin.previewDudeImport).toHaveBeenCalledTimes(1);
    expect(admin.startDudeImport).not.toHaveBeenCalled();
    const start = byId(el, 'dude-import-start') as HTMLButtonElement;
    start.click();
    start.click();
    await settle(fixture);
    expect(admin.startDudeImport).toHaveBeenCalledTimes(1);
    expect(admin.startDudeImport).toHaveBeenCalledWith(expect.objectContaining({ confirmToken: 'itok', uploadId: 'up_1' }));
  });
});
