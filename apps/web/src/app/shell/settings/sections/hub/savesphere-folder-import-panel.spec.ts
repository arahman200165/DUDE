import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { SaveSphereFolderImportPanel } from './savesphere-folder-import-panel';
import { folderPreview, provideFolderBridge } from './savesphere-folder-import.spec-helper';
import { byId, settle } from './savesphere-import.spec-helper';

async function setup(extra: Parameters<typeof provideFolderBridge>[0] = {}, present = true) {
  TestBed.resetTestingModule();
  const bridge = provideFolderBridge(extra, present);
  const fixture = TestBed.createComponent(SaveSphereFolderImportPanel);
  const el = fixture.nativeElement as HTMLElement;
  await settle(fixture);
  return { fixture, el, bridge };
}
type Fx = { whenStable(): Promise<unknown>; detectChanges(): void };
const click = async (fixture: Fx, el: HTMLElement, id: string): Promise<void> => { (byId(el, id) as HTMLButtonElement).click(); await settle(fixture); };

describe('Import a folder panel (desktop)', () => {
  it('renders nothing without the desktop bridge', async () => {
    const { el } = await setup({}, false);
    expect(byId(el, 'folder-import')).toBeNull();
  });

  it('says the folder is only read, and picks nothing until asked', async () => {
    const { el, bridge } = await setup();
    expect(el.textContent).toContain('only reads the folder');
    expect(bridge.fs.pickDirectory).not.toHaveBeenCalled();
    expect(bridge.saveSphereImport.previewFolder).not.toHaveBeenCalled();
  });

  it('picks with the native picker, reviews that folder and sends nothing; the name and paths are data', async () => {
    const { fixture, el, bridge } = await setup();
    await click(fixture, el, 'folder-import-pick');
    expect(bridge.fs.pickDirectory).toHaveBeenCalledTimes(1);
    expect(bridge.saveSphereImport.previewFolder).toHaveBeenCalledWith('C:\\notes\\vault');
    expect(bridge.saveSphereImport.startFolder).not.toHaveBeenCalled();
    expect(byId(el, 'folder-import-summary')?.textContent).toBe('5 files, 2.0 KiB, of which 4 Markdown or text.');
    expect(byId(el, 'folder-import-nothing')?.textContent).toBe('Nothing has been sent yet.');
    expect(byId(el, 'folder-import-review')?.querySelector('code')?.textContent).toBe('Vault <1>');
    expect(byId(el, 'folder-import-samples')?.textContent).toContain('b/c.md');
    expect(byId(el, 'folder-import-live')?.textContent).toContain('Nothing has been sent yet');
  });

  it('a cancelled picker changes nothing', async () => {
    const { fixture, el, bridge } = await setup({ pick: async () => ({ canceled: true }) });
    await click(fixture, el, 'folder-import-pick');
    expect(bridge.saveSphereImport.previewFolder).not.toHaveBeenCalled();
    expect(byId(el, 'folder-import-review')).toBeNull();
    expect(byId(el, 'folder-import-live')?.textContent).toContain('No folder was chosen');
  });

  it('Send uses that review\'s token once and says nothing is imported until reviewed on the Hub', async () => {
    const { fixture, el, bridge } = await setup();
    await click(fixture, el, 'folder-import-pick');
    const send = byId(el, 'folder-import-send') as HTMLButtonElement;
    send.click();
    send.click();
    await settle(fixture);
    expect(bridge.saveSphereImport.startFolder).toHaveBeenCalledTimes(1);
    expect(bridge.saveSphereImport.startFolder).toHaveBeenCalledWith('tok-1');
    expect(byId(el, 'folder-import-review')).toBeNull();
    expect(byId(el, 'folder-import-done')?.textContent).toContain('Nothing is imported until you review');
  });

  it('words each closed refusal and never the main process text', async () => {
    const owner = await setup({ start: async () => ({ ok: false, error: { code: 'owner-not-signed-in', message: 'C:\\secret\\leak' } }) });
    await click(owner.fixture, owner.el, 'folder-import-pick');
    await click(owner.fixture, owner.el, 'folder-import-send');
    expect(byId(owner.el, 'folder-import-error')?.textContent).toContain('Sign in as the Hub owner');
    expect(owner.el.textContent).not.toContain('secret');
  });

  it('a refused review shows the sentence and keeps nothing', async () => {
    const { fixture, el } = await setup({ preview: async () => ({ ok: false, error: { code: 'empty', message: 'x' } }) });
    await click(fixture, el, 'folder-import-pick');
    expect(byId(el, 'folder-import-error')?.textContent).toContain('no files that can be imported');
    expect(byId(el, 'folder-import-review')).toBeNull();
  });

  it('warns when the folder was cut at the import limit and lists what was left out', async () => {
    const { fixture, el } = await setup({ preview: async () => ({ ok: true, result: folderPreview({ truncated: true, skippedTooLarge: 2 }) }) });
    await click(fixture, el, 'folder-import-pick');
    expect(byId(el, 'folder-import-skipped')?.textContent).toContain('3 left out');
    expect(el.textContent).toContain('larger than one import allows');
  });
});
