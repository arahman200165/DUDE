import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { dudeImportPreview } from '../../../../core/savesphere/savesphere-import.spec-helper';
import { SaveSphereDudeImportPanel } from './savesphere-dude-import-panel';
import { aFile, allById, byId, chooseFile, provideImportAdmin, settle } from './savesphere-import.spec-helper';

const PASSPHRASE = 'the passphrase of the vault';

async function setup(extra: Record<string, unknown> = {}) {
  const admin = provideImportAdmin(extra);
  const fixture = TestBed.createComponent(SaveSphereDudeImportPanel);
  const el = fixture.nativeElement as HTMLElement;
  await settle(fixture);
  return { fixture, el, admin };
}
type Fx = { whenStable(): Promise<unknown>; detectChanges(): void };
const click = async (fixture: Fx, el: HTMLElement, id: string): Promise<void> => { (byId(el, id) as HTMLButtonElement).click(); await settle(fixture); };
async function review(fixture: Fx, el: HTMLElement): Promise<void> {
  chooseFile(byId(el, 'dude-import-file') as HTMLInputElement, aFile('export.tar.gz'));
  await settle(fixture);
  await click(fixture, el, 'dude-import-review');
}

describe('DUDE-DevTools import panel', () => {
  it('renders nothing where the port has no import methods', async () => {
    const admin = provideImportAdmin();
    delete (admin as Partial<typeof admin>).previewDudeImport;
    const fixture = TestBed.createComponent(SaveSphereDudeImportPanel);
    await settle(fixture);
    expect(byId(fixture.nativeElement, 'dude-import')).toBeNull();
  });

  it('uploads and verifies, then shows counts and the library state; nothing is imported', async () => {
    const { fixture, el, admin } = await setup();
    await review(fixture, el);
    expect(admin.uploadImportArchive).toHaveBeenCalledTimes(1);
    expect(admin.previewDudeImport).toHaveBeenCalledWith('up_1');
    expect(byId(el, 'dude-import-nothing')?.textContent).toContain('Nothing has been imported yet');
    expect(byId(el, 'dude-import-count-items')?.textContent).toBe('10');
    expect(byId(el, 'dude-import-library')?.textContent).toBe('This library is empty.');
    expect(admin.startDudeImport).not.toHaveBeenCalled();
    expect((byId(el, 'dude-import-mode-into-empty') as HTMLInputElement).checked).toBe(true);
  });

  it('Start sends the upload, mode and the preview token once, then follows the job to Imported', async () => {
    const { fixture, el, admin } = await setup();
    await review(fixture, el);
    const start = byId(el, 'dude-import-start') as HTMLButtonElement;
    start.click();
    start.click();
    await settle(fixture);
    expect(admin.startDudeImport).toHaveBeenCalledTimes(1);
    expect(admin.startDudeImport).toHaveBeenCalledWith({ uploadId: 'up_1', mode: 'into-empty', confirmToken: 'itok' });
    expect(byId(el, 'dude-import-preview')).toBeNull();
    expect(byId(el, 'dude-import-live')?.textContent).toContain('started');
  });

  it('into-empty is not offered for a library that is not empty; copies are the default and the conflicts are said', async () => {
    const { fixture, el, admin } = await setup({
      previewDudeImport: vi.fn(async () => dudeImportPreview({ library: { empty: false, items: 4, collections: 1, tags: 1 }, modes: { intoEmpty: false, mergeAsCopies: true }, conflicts: { items: 2, collections: 0, attachments: 0, links: 0 } })),
    });
    await review(fixture, el);
    expect((byId(el, 'dude-import-mode-into-empty') as HTMLInputElement).disabled).toBe(true);
    expect((byId(el, 'dude-import-mode-merge-as-copies') as HTMLInputElement).checked).toBe(true);
    expect(byId(el, 'dude-import-conflicts')?.textContent).toContain('2 identifiers');
    await click(fixture, el, 'dude-import-start');
    expect(admin.startDudeImport).toHaveBeenCalledWith({ uploadId: 'up_1', mode: 'merge-as-copies', confirmToken: 'itok' });
  });

  const withVault = () => vi.fn(async () => dudeImportPreview({ vault: { present: true, items: 2, passphraseRequired: true } }));

  it('a package with a vault leaves it out by default (skipVault)', async () => {
    const first = await setup({ previewDudeImport: withVault() });
    await review(first.fixture, first.el);
    await click(first.fixture, first.el, 'dude-import-start');
    expect(first.admin.startDudeImport).toHaveBeenCalledWith({ uploadId: 'up_1', mode: 'into-empty', confirmToken: 'itok', skipVault: true });
  });

  it('a package vault is imported only with its passphrase, which is kept nowhere', async () => {
    const second = await setup({ previewDudeImport: withVault() });
    await review(second.fixture, second.el);
    await click(second.fixture, second.el, 'dude-import-vault-include');
    expect((byId(second.el, 'dude-import-start') as HTMLButtonElement).disabled).toBe(true);
    expect(byId(second.el, 'dude-import-problem')?.textContent).toContain('passphrase');
    const pass = byId(second.el, 'dude-import-pass') as HTMLInputElement;
    pass.value = PASSPHRASE;
    pass.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(second.fixture);
    await click(second.fixture, second.el, 'dude-import-start');
    expect(second.admin.startDudeImport).toHaveBeenCalledWith({ uploadId: 'up_1', mode: 'into-empty', confirmToken: 'itok', exportPassphrase: PASSPHRASE });
    expect(second.el.innerHTML).not.toContain(PASSPHRASE);
    expect(JSON.stringify(Object.fromEntries(Object.entries(localStorage)))).not.toContain(PASSPHRASE);
  });

  it('words a package that failed verification by its closed reason, never the Hub text', async () => {
    const { fixture, el, admin } = await setup({ previewDudeImport: vi.fn(async () => { throw new HubAdminError('bad-request', 'Evil <img src=x> from the package (manifest-tampered)'); }) });
    await review(fixture, el);
    expect(byId(el, 'dude-import-error')?.textContent).toContain('failed its integrity check');
    expect(byId(el, 'dude-import-error')?.textContent).not.toContain('Evil');
    expect(el.querySelector('img')).toBeNull();
    expect(admin.startDudeImport).not.toHaveBeenCalled();
    expect(byId(el, 'dude-import-preview')).toBeNull();
  });

  it('a refused start (the library changed, a cancelled password prompt) imports nothing and asks for a new review', async () => {
    const { fixture, el } = await setup({ startDudeImport: vi.fn(async () => { throw new HubAdminError('step-up-required', 'cancelled'); }) });
    await review(fixture, el);
    await click(fixture, el, 'dude-import-start');
    expect(byId(el, 'dude-import-error')?.textContent).toContain('Nothing was imported');
    expect(byId(el, 'dude-import-preview')).toBeNull();
  });

  it('lists past package imports with a word for each state', async () => {
    const { el } = await setup();
    const rows = allById(el, 'dude-import-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('Imported');
  });
});
