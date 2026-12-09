import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { WorkDeviceService } from '../../../../core/savesphere/savesphere-work-device.service';
import { byId } from './savesphere-mail-panels.spec-helper';
import { SaveSphereWorkDevicePanel } from './savesphere-work-device-panel';

describe('Work device panel', () => {
  beforeEach(() => { localStorage.clear(); TestBed.resetTestingModule(); });

  it('is off by default and says what turning it on does', () => {
    const fixture = TestBed.createComponent(SaveSphereWorkDevicePanel);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect((byId(el, 'work-device-toggle') as HTMLInputElement).checked).toBe(false);
    expect(byId(el, 'work-device-hint')?.textContent).toContain('labelled work');
    expect(byId(el, 'work-device-hint')?.textContent).toContain('never synced');
  });

  it('turning it on is a device setting, announced politely, and turning it off clears it', () => {
    const fixture = TestBed.createComponent(SaveSphereWorkDevicePanel);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const box = byId(el, 'work-device-toggle') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(TestBed.inject(WorkDeviceService).enabled()).toBe(true);
    expect(byId(el, 'work-device-status')?.textContent).toContain('labelled work');
    expect((byId(el, 'work-device-status') as HTMLElement).getAttribute('aria-live')).toBe('polite');
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(TestBed.inject(WorkDeviceService).enabled()).toBe(false);
  });
});
