import { describe, expect, it } from 'vitest';
import { EMPLOYER_REMINDER_TEXT } from '../../core/savesphere/savesphere-work-device';
import { captureStatus, byId, click, setupPanel, settle, typeInto } from './watch-capture.spec-helper';

describe('Capture to SaveSphere controls (Watched Folders)', () => {
  it('starts off, states the read-only promise and calls nothing', async () => {
    const { el, watch } = await setupPanel();
    expect(byId(el, 'watch-capture-word')?.textContent).toContain('Off');
    expect(byId(el, 'watch-capture-readonly')?.textContent).toContain('never moves, renames or deletes');
    expect(byId(el, 'watch-capture-readonly')?.textContent).toContain('not removed from SaveSphere');
    expect(byId(el, 'watch-capture-enable')).toBeNull();
    expect(watch.update).not.toHaveBeenCalled();
    expect(watch.previewExisting).not.toHaveBeenCalled();
  });

  it('turns capture on with the settings in the editors (personal device: no reminder)', async () => {
    const { fixture, el, watch } = await setupPanel();
    click(byId(el, 'watch-capture-open-setup'));
    fixture.detectChanges();
    expect(byId(el, 'employer-reminder')).toBeNull();
    typeInto(byId(el, 'watch-capture-include'), '*.md\n*.pdf');
    typeInto(byId(el, 'watch-capture-exclude'), 'drafts/**');
    typeInto(byId(el, 'watch-capture-size'), '200');
    (byId(el, 'watch-capture-unit') as HTMLSelectElement).value = 'MiB';
    byId(el, 'watch-capture-unit')?.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    click(byId(el, 'watch-capture-enable'));
    await settle(fixture);
    expect(watch.update).toHaveBeenCalledTimes(1);
    expect(watch.update).toHaveBeenCalledWith('folder-1', { capture: { enabled: true, include: ['*.md', '*.pdf'], exclude: ['drafts/**'], maxFileBytes: 200 * 1024 * 1024 } });
    expect(byId(el, 'watch-capture-word')?.textContent).toContain('Capturing');
    expect(byId(el, 'watch-capture-existing')).not.toBeNull();
    expect(watch.previewExisting).not.toHaveBeenCalled();
    expect(watch.importExisting).not.toHaveBeenCalled();
  });

  it('on a Work device shows the employer reminder and will not turn capture on until it is acknowledged', async () => {
    const { fixture, el, watch } = await setupPanel({ workDevice: true });
    click(byId(el, 'watch-capture-open-setup'));
    fixture.detectChanges();
    expect(byId(el, 'employer-reminder-text')?.textContent).toBe(EMPLOYER_REMINDER_TEXT['watched-folders']);
    const enable = byId(el, 'watch-capture-enable') as HTMLButtonElement;
    expect(enable.disabled).toBe(true);
    enable.click();
    await settle(fixture);
    expect(watch.update).not.toHaveBeenCalled();
    const box = byId(el, 'employer-reminder-ack') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect((byId(el, 'watch-capture-enable') as HTMLButtonElement).disabled).toBe(false);
    click(byId(el, 'watch-capture-enable'));
    await settle(fixture);
    expect(watch.update).toHaveBeenCalledTimes(1);
  });

  it('cancelling the setup forgets the acknowledgement', async () => {
    const { fixture, el } = await setupPanel({ workDevice: true });
    click(byId(el, 'watch-capture-open-setup'));
    fixture.detectChanges();
    const box = byId(el, 'employer-reminder-ack') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    click(byId(el, 'watch-capture-cancel-setup'));
    fixture.detectChanges();
    click(byId(el, 'watch-capture-open-setup'));
    fixture.detectChanges();
    expect((byId(el, 'employer-reminder-ack') as HTMLInputElement).checked).toBe(false);
  });

  it('says background watching is off and turns it on only with the explicit button', async () => {
    const { fixture, el, watch } = await setupPanel({ watching: false });
    click(byId(el, 'watch-capture-open-setup'));
    fixture.detectChanges();
    expect(byId(el, 'watch-capture-watching-note')?.textContent).toContain('Background watching is off');
    expect(byId(el, 'watch-capture-enable')?.textContent).toContain('background watching');
    expect(watch.setSettings).not.toHaveBeenCalled();
    click(byId(el, 'watch-capture-enable'));
    await settle(fixture);
    expect(watch.setSettings).toHaveBeenCalledWith({ enabled: true });
    expect(watch.update).toHaveBeenCalledTimes(1);
  });

  it('shows what is wrong with a pattern or the size and will not turn capture on', async () => {
    const { fixture, el, watch } = await setupPanel();
    click(byId(el, 'watch-capture-open-setup'));
    typeInto(byId(el, 'watch-capture-include'), '../outside');
    typeInto(byId(el, 'watch-capture-size'), '9');
    fixture.detectChanges();
    expect(byId(el, 'watch-capture-include-error')?.textContent).toContain('relative');
    expect(byId(el, 'watch-capture-size-error')?.textContent).toContain('1 KiB to 4 GiB');
    expect(byId(el, 'watch-capture-include')?.getAttribute('aria-invalid')).toBe('true');
    expect((byId(el, 'watch-capture-enable') as HTMLButtonElement).disabled).toBe(true);
    expect(watch.update).not.toHaveBeenCalled();
  });

  it('every field has a label and the status is a polite live region', async () => {
    const { el } = await setupPanel({ folder: { capture: { enabled: true, include: [], exclude: [], maxFileBytes: 1024 ** 3 }, captureStatus: captureStatus() } });
    for (const id of ['watch-capture-include', 'watch-capture-exclude', 'watch-capture-size', 'watch-capture-unit']) {
      const field = byId(el, id) as HTMLElement;
      expect(el.querySelector(`label[for="${field.id}"]`), id).not.toBeNull();
    }
    const live = byId(el, 'watch-capture-live') as HTMLElement;
    expect(live.getAttribute('role')).toBe('status');
    expect(live.getAttribute('aria-live')).toBe('polite');
  });

  it('shows the status word with a glyph and the counts, Catching up during a reconcile scan, and the closed error sentence', async () => {
    const enabled = { enabled: true, include: [], exclude: [], maxFileBytes: 1024 ** 3 };
    const { fixture, el, watch } = await setupPanel({ folder: { capture: enabled, captureStatus: captureStatus({ captured: 7, skipped: 2, lastScanAt: '2026-12-09T10:00:00.000Z' }) } });
    expect(byId(el, 'watch-capture-word')?.textContent).toContain('Capturing');
    expect(byId(el, 'watch-capture-word')?.textContent).toContain('✓');
    expect(byId(el, 'watch-capture-row-captured')?.textContent).toBe('7');
    expect(byId(el, 'watch-capture-row-skipped')?.textContent).toBe('2');
    watch.state = { ...watch.state, folders: [{ ...watch.state.folders[0]!, captureStatus: captureStatus({ phase: 'scanning', progress: { done: 3, total: 10 } }) }] };
    watch.push();
    await settle(fixture);
    expect(byId(el, 'watch-capture-word')?.textContent).toContain('Catching up');
    expect(byId(el, 'watch-capture-detail')?.textContent).toContain('3 of 10 files');
    watch.state = { ...watch.state, folders: [{ ...watch.state.folders[0]!, captureStatus: captureStatus({ lastError: 'folder-unavailable' }) }] };
    watch.push();
    await settle(fixture);
    expect(byId(el, 'watch-capture-word')?.textContent).toContain('Needs attention');
    expect(byId(el, 'watch-capture-error')?.textContent).toContain('unplugged drive');
  });

  it('saves edited settings as a whole object and warns that new patterns list existing files', async () => {
    const enabled = { enabled: true, include: [], exclude: [], maxFileBytes: 1024 ** 3 };
    const { fixture, el, watch } = await setupPanel({ folder: { capture: enabled, captureStatus: captureStatus() } });
    expect(byId(el, 'watch-capture-save')).toBeNull();
    typeInto(byId(el, 'watch-capture-exclude'), 'tmp/**');
    fixture.detectChanges();
    expect(byId(el, 'watch-capture-globs-change')?.textContent).toContain('not captured automatically');
    click(byId(el, 'watch-capture-save'));
    await settle(fixture);
    expect(watch.update).toHaveBeenCalledWith('folder-1', { capture: { enabled: true, include: [], exclude: ['tmp/**'], maxFileBytes: 1024 ** 3 } });
    expect(byId(el, 'watch-capture-save')).toBeNull();
  });

  it('a push from the main process does not overwrite a draft in progress, and Discard restores the saved settings', async () => {
    const enabled = { enabled: true, include: ['*.md'], exclude: [], maxFileBytes: 1024 ** 3 };
    const { fixture, el, watch } = await setupPanel({ folder: { capture: enabled, captureStatus: captureStatus() } });
    typeInto(byId(el, 'watch-capture-include'), '*.pdf');
    watch.push();
    await settle(fixture);
    expect((byId(el, 'watch-capture-include') as HTMLTextAreaElement).value).toBe('*.pdf');
    click(byId(el, 'watch-capture-discard'));
    await settle(fixture);
    expect((byId(el, 'watch-capture-include') as HTMLTextAreaElement).value).toBe('*.md');
  });

  it('turning capture off is two steps and keeps the saved settings', async () => {
    const enabled = { enabled: true, include: ['*.md'], exclude: [], maxFileBytes: 1024 ** 3 };
    const { fixture, el, watch } = await setupPanel({ folder: { capture: enabled, captureStatus: captureStatus() } });
    click(byId(el, 'watch-capture-off'));
    fixture.detectChanges();
    expect(watch.update).not.toHaveBeenCalled();
    expect(byId(el, 'watch-capture-off-confirm')?.textContent).toContain('What is already in SaveSphere stays');
    click(byId(el, 'watch-capture-off-apply'));
    await settle(fixture);
    expect(watch.update).toHaveBeenCalledWith('folder-1', { capture: { ...enabled, enabled: false } });
    expect(byId(el, 'watch-capture-word')?.textContent).toContain('Off');
  });

  it('a refused update shows the main process sentence', async () => {
    const { fixture, el, watch } = await setupPanel();
    watch.update.mockResolvedValueOnce({ ok: false, error: 'The file size limit must be from 1 KiB to 4 GiB.' });
    click(byId(el, 'watch-capture-open-setup'));
    fixture.detectChanges();
    click(byId(el, 'watch-capture-enable'));
    await settle(fixture);
    expect(byId(el, 'watch-capture-message')?.textContent).toContain('1 KiB to 4 GiB');
    expect(byId(el, 'watch-capture-word')?.textContent).toContain('Off');
  });
});
