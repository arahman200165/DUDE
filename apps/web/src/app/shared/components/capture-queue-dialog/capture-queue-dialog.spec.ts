import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { CaptureQueueDialog, type CaptureQueueDialogView } from './capture-queue-dialog';

const view = (over: Partial<CaptureQueueDialogView> = {}): CaptureQueueDialogView => ({
  title: "2 captures haven't uploaded yet", body: 'Signing out deletes them.', states: '1 waiting to upload, 1 failed', unencryptedWarning: 'The exported file is not encrypted.', consentText: 'I understand.',
  consent: false, exporting: false, exported: false, error: null, exportNote: '', cancelLabel: 'Cancel', confirmLabel: 'Sign out and delete', ...over,
});

@Component({
  imports: [CaptureQueueDialog],
  template: `<app-capture-queue-dialog [view]="v()" (exportRequested)="log.push('export')" (cancelled)="log.push('cancel')" (consentChange)="log.push('consent:' + $event)" (confirmed)="log.push('confirm')" />`,
})
class Host {
  readonly v = signal(view());
  readonly log: string[] = [];
}

const q = (el: HTMLElement, id: string): HTMLElement | null => el.querySelector(`[data-testid="${id}"]`);

describe('CaptureQueueDialog', () => {
  async function setup() {
    const fixture = TestBed.createComponent(Host);
    fixture.autoDetectChanges();
    await fixture.whenStable();
    return { fixture, el: fixture.nativeElement as HTMLElement, host: fixture.componentInstance };
  }

  it('is a labelled modal alertdialog that names the count, the states and the unencrypted export', async () => {
    const { el } = await setup();
    const dialog = q(el, 'capture-queue-dialog')!;
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(el.querySelector(`#${dialog.getAttribute('aria-labelledby')}`)?.textContent).toContain("2 captures haven't uploaded yet");
    expect(q(el, 'capture-queue-states')?.textContent).toContain('1 waiting to upload, 1 failed');
    expect(q(el, 'capture-queue-unencrypted')?.textContent).toContain('not encrypted');
  });

  it('marks the safe way out as the initial focus (the CDK focus trap moves it there; jsdom has no layout, so the move itself is not observable here) and never the delete button', async () => {
    const { el } = await setup();
    expect(q(el, 'capture-queue-cancel')?.hasAttribute('cdkfocusinitial')).toBe(true);
    expect(q(el, 'capture-queue-confirm')?.hasAttribute('cdkfocusinitial')).toBe(false);
    expect(q(el, 'capture-queue-dialog')?.hasAttribute('cdktrapfocusautocapture')).toBe(true);
  });

  it('keeps the delete button disabled until the consent line is ticked, and while exporting', async () => {
    const { fixture, el, host } = await setup();
    const confirm = q(el, 'capture-queue-confirm') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    host.v.set(view({ consent: true }));
    fixture.detectChanges();
    expect(confirm.disabled).toBe(false);
    host.v.set(view({ consent: true, exporting: true }));
    fixture.detectChanges();
    expect(confirm.disabled).toBe(true);
  });

  it('emits export, cancel, consent and confirm from their own controls only', async () => {
    const { fixture, el, host } = await setup();
    host.v.set(view({ consent: true }));
    fixture.detectChanges();
    (q(el, 'capture-queue-export') as HTMLButtonElement).click();
    (q(el, 'capture-queue-cancel') as HTMLButtonElement).click();
    const box = q(el, 'capture-queue-consent') as HTMLInputElement;
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    (q(el, 'capture-queue-confirm') as HTMLButtonElement).click();
    q(el, 'capture-queue-dialog')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(host.log).toEqual(['export', 'cancel', 'consent:false', 'confirm', 'cancel']);
  });

  it('says when an export is saved and when it failed, in live regions', async () => {
    const { fixture, el, host } = await setup();
    host.v.set(view({ exported: true, exportNote: '1 file could not be read and is not in it.' }));
    fixture.detectChanges();
    expect(q(el, 'capture-queue-exported')?.textContent).toContain('1 file could not be read');
    host.v.set(view({ error: 'The file could not be made.' }));
    fixture.detectChanges();
    expect(q(el, 'capture-queue-error')?.getAttribute('role')).toBe('alert');
  });
});
