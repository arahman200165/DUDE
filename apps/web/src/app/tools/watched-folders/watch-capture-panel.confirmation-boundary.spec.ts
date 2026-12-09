import { describe, expect, it } from 'vitest';
import { WATCH_CAPTURE_CONSEQUENCE_CLASS, WATCH_CAPTURE_IMPORT_ACTION } from '../../core/savesphere/savesphere-watch-capture';
import { IMPORT_RESULT, byId, captureStatus, click, previewOf, setupPanel, settle } from './watch-capture.spec-helper';

/**
 * Destructive-Action Contract for "Import N existing files" (32-SS3, Milestone 910 part B; PD-194; class `remote-write`: it sends copies of the files already in a watched folder to the owner's Hub
 * and never touches the source files). Step one, "Preview existing files", only counts; step two, "Import N existing files" inside the preview, is the one gesture that sends, with the single-use
 * token the preview returned. Rendering, turning capture on, previewing, cancelling, "Don't import existing files" and a second click while working never send.
 */

const ENABLED = { enabled: true, include: [], exclude: [], maxFileBytes: 1024 ** 3 };
const enabledFolder = { capture: ENABLED, captureStatus: captureStatus({ existingNotImported: 12 }) };

async function previewed(over: Parameters<typeof previewOf>[0] = {}) {
  const t = await setupPanel({ folder: enabledFolder });
  t.watch.previewExisting.mockResolvedValue({ ok: true, value: previewOf(over) });
  click(byId(t.el, 'watch-capture-preview'));
  await settle(t.fixture);
  return t;
}

describe('Import existing files confirmation boundary', () => {
  it('declares its action and consequence class', () => {
    expect(WATCH_CAPTURE_IMPORT_ACTION).toBe('savesphere.watch-import-existing');
    expect([...WATCH_CAPTURE_CONSEQUENCE_CLASS]).toEqual(['remote-write']);
  });

  it('rendering the controls and turning capture on never previews or imports', async () => {
    const { fixture, el, watch } = await setupPanel();
    click(byId(el, 'watch-capture-open-setup'));
    fixture.detectChanges();
    click(byId(el, 'watch-capture-enable'));
    await settle(fixture);
    expect(byId(el, 'watch-capture-existing')).not.toBeNull();
    expect(byId(el, 'watch-capture-import')).toBeNull();
    expect(watch.previewExisting).not.toHaveBeenCalled();
    expect(watch.importExisting).not.toHaveBeenCalled();
  });

  it('Preview shows the counts and sends nothing', async () => {
    const { el, watch } = await previewed();
    expect(watch.previewExisting).toHaveBeenCalledTimes(1);
    expect(watch.importExisting).not.toHaveBeenCalled();
    expect(byId(el, 'watch-capture-preview-box')?.textContent).toContain('12 existing files would be imported');
    expect(byId(el, 'watch-capture-nothing-sent')?.textContent).toContain('Nothing has been sent yet');
    expect(byId(el, 'watch-capture-samples')?.textContent).toContain('docs/b.pdf');
    expect(byId(el, 'watch-capture-import')?.textContent).toBe('Import 12 existing files');
  });

  it('Import sends exactly once with the preview token, even when clicked twice', async () => {
    const { fixture, el, watch } = await previewed();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    watch.importExisting.mockImplementation(async () => { await gate; return { ok: true as const, value: IMPORT_RESULT }; });
    const button = byId(el, 'watch-capture-import') as HTMLButtonElement;
    button.click();
    button.click();
    fixture.detectChanges();
    expect(byId(el, 'watch-capture-importing')).not.toBeNull();
    release();
    await settle(fixture);
    expect(watch.importExisting).toHaveBeenCalledTimes(1);
    expect(watch.importExisting).toHaveBeenCalledWith('folder-1', 'tok-1');
    expect(byId(el, 'watch-capture-done')?.textContent).toContain('12 files were sent to SaveSphere');
  });

  it('a second import needs a new preview: the button is gone after the first', async () => {
    const { fixture, el, watch } = await previewed();
    click(byId(el, 'watch-capture-import'));
    await settle(fixture);
    expect(byId(el, 'watch-capture-import')).toBeNull();
    expect(watch.importExisting).toHaveBeenCalledTimes(1);
  });

  it('an expired preview cannot be imported and offers Preview again', async () => {
    const { fixture, el, watch } = await previewed({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(byId(el, 'watch-capture-import')).toBeNull();
    expect(byId(el, 'watch-capture-expired')?.textContent).toContain('ran out');
    expect(watch.importExisting).not.toHaveBeenCalled();
    watch.previewExisting.mockResolvedValue({ ok: true, value: previewOf({ token: 'tok-2' }) });
    click(byId(el, 'watch-capture-preview-again'));
    await settle(fixture);
    click(byId(el, 'watch-capture-import'));
    await settle(fixture);
    expect(watch.importExisting).toHaveBeenCalledWith('folder-1', 'tok-2');
  });

  it('a preview with no files offers no import', async () => {
    const { el, watch } = await previewed({ files: 0, bytes: 0, noteFiles: 0, samples: [] });
    expect(byId(el, 'watch-capture-import')).toBeNull();
    expect(watch.importExisting).not.toHaveBeenCalled();
  });

  it('Cancel and "Don\'t import existing files" end without sending and keep capture on', async () => {
    const { fixture, el, watch } = await previewed();
    click(byId(el, 'watch-capture-cancel-preview'));
    await settle(fixture);
    expect(byId(el, 'watch-capture-preview-box')).toBeNull();
    click(byId(el, 'watch-capture-preview'));
    await settle(fixture);
    click(byId(el, 'watch-capture-decline-preview'));
    await settle(fixture);
    expect(watch.importExisting).not.toHaveBeenCalled();
    expect(watch.update).not.toHaveBeenCalled();
    expect(byId(el, 'watch-capture-word')?.textContent).toContain('Capturing');
  });

  it('"Don\'t import existing files" on the first prompt only keeps future captures on', async () => {
    const { fixture, el, watch } = await setupPanel();
    click(byId(el, 'watch-capture-open-setup'));
    fixture.detectChanges();
    click(byId(el, 'watch-capture-enable'));
    await settle(fixture);
    expect(byId(el, 'watch-capture-decline')?.textContent).toContain("Don't import existing files");
    click(byId(el, 'watch-capture-decline'));
    await settle(fixture);
    expect(watch.previewExisting).not.toHaveBeenCalled();
    expect(watch.importExisting).not.toHaveBeenCalled();
    expect(watch.update).toHaveBeenCalledTimes(1);
    expect(byId(el, 'watch-capture-word')?.textContent).toContain('Capturing');
  });

  it('a failed import says so and is never retried by itself', async () => {
    const { fixture, el, watch } = await previewed();
    watch.importExisting.mockResolvedValue({ ok: false, error: 'The capture settings changed after the preview. Preview again.' });
    click(byId(el, 'watch-capture-import'));
    await settle(fixture);
    expect(byId(el, 'watch-capture-failed')?.textContent).toContain('Preview again');
    expect(watch.importExisting).toHaveBeenCalledTimes(1);
    expect(byId(el, 'watch-capture-import')).toBeNull();
  });

  it('Preview is not offered while the existing files are still being listed', async () => {
    const { el } = await setupPanel({ folder: { capture: ENABLED, captureStatus: captureStatus({ phase: 'baseline', existingNotImported: 3 }) } });
    expect((byId(el, 'watch-capture-preview') as HTMLButtonElement).disabled).toBe(true);
  });
});
