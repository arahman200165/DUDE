import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { FOLDER_IMPORT_ACTION, FOLDER_IMPORT_CONSEQUENCE_CLASS } from '../../../../core/savesphere/savesphere-folder-import';
import { SaveSphereFolderImportPanel } from './savesphere-folder-import-panel';
import { provideFolderBridge } from './savesphere-folder-import.spec-helper';
import { byId, settle } from './savesphere-import.spec-helper';

/**
 * Destructive-Action Contract for "Import a folder" on the desktop (32-SS3, Milestone 913; class `remote-write`: the folder's files are zipped and uploaded to the Hub, where they only become a run
 * to review; the folder is read-only). Step one, picking and reviewing, sends nothing; step two, "Send to the Hub" inside the review, is the one gesture that does, with that review's token, once.
 */
async function setup(extra: Parameters<typeof provideFolderBridge>[0] = {}) {
  TestBed.resetTestingModule();
  const bridge = provideFolderBridge(extra);
  const fixture = TestBed.createComponent(SaveSphereFolderImportPanel);
  await settle(fixture);
  return { fixture, el: fixture.nativeElement as HTMLElement, bridge };
}
type Fx = { whenStable(): Promise<unknown>; detectChanges(): void };
const click = async (fixture: Fx, el: HTMLElement, id: string): Promise<void> => { (byId(el, id) as HTMLButtonElement).click(); await settle(fixture); };

describe('Import a folder confirmation boundary', () => {
  it('declares its action and consequence class', () => {
    expect(FOLDER_IMPORT_ACTION).toBe('savesphere.import-folder');
    expect([...FOLDER_IMPORT_CONSEQUENCE_CLASS]).toEqual(['remote-write']);
  });

  it('rendering and opening the page send nothing', async () => {
    const { bridge, el } = await setup();
    expect(bridge.saveSphereImport.startFolder).not.toHaveBeenCalled();
    expect(byId(el, 'folder-import-send')).toBeNull();
  });

  it('picking and reviewing a folder send nothing, however often', async () => {
    const { fixture, el, bridge } = await setup();
    await click(fixture, el, 'folder-import-pick');
    await click(fixture, el, 'folder-import-again');
    expect(bridge.saveSphereImport.previewFolder).toHaveBeenCalledTimes(2);
    expect(bridge.saveSphereImport.startFolder).not.toHaveBeenCalled();
    expect(byId(el, 'folder-import-nothing')?.textContent).toContain('Nothing has been sent yet');
  });

  it('Cancel discards the review without sending', async () => {
    const { fixture, el, bridge } = await setup();
    await click(fixture, el, 'folder-import-pick');
    await click(fixture, el, 'folder-import-cancel');
    expect(bridge.saveSphereImport.startFolder).not.toHaveBeenCalled();
    expect(byId(el, 'folder-import-review')).toBeNull();
  });

  it('only Send in the review sends, once, with the token of that review; a second Send has nothing to spend', async () => {
    const { fixture, el, bridge } = await setup();
    await click(fixture, el, 'folder-import-pick');
    const send = byId(el, 'folder-import-send') as HTMLButtonElement;
    send.click();
    send.click();
    await settle(fixture);
    expect(bridge.saveSphereImport.startFolder).toHaveBeenCalledTimes(1);
    expect(bridge.saveSphereImport.startFolder).toHaveBeenCalledWith('tok-1');
    expect(byId(el, 'folder-import-send')).toBeNull();
  });

  it('a refused send ends the review: the token is spent and the owner must review again', async () => {
    const { fixture, el, bridge } = await setup({ start: async () => ({ ok: false, error: { code: 'confirmation-required', message: 'x' } }) });
    await click(fixture, el, 'folder-import-pick');
    await click(fixture, el, 'folder-import-send');
    expect(byId(el, 'folder-import-send')).toBeNull();
    expect(byId(el, 'folder-import-error')?.textContent).toContain('Review the folder again');
    expect(bridge.saveSphereImport.startFolder).toHaveBeenCalledTimes(1);
  });
});
