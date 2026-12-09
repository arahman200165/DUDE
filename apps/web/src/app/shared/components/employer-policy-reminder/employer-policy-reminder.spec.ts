import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { EMPLOYER_REMINDER_TEXT } from '../../../core/savesphere/savesphere-work-device';
import { EmployerPolicyReminder } from './employer-policy-reminder';

@Component({
  imports: [EmployerPolicyReminder],
  template: `<app-employer-policy-reminder feature="mirror" [(acknowledged)]="ack" />`,
})
class Host {
  ack = false;
}

describe('EmployerPolicyReminder', () => {
  it('shows the fixed words for its feature and a checkbox that is the acknowledge step', async () => {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="employer-reminder-text"]')?.textContent).toBe(EMPLOYER_REMINDER_TEXT.mirror);
    const box = el.querySelector('[data-testid="employer-reminder-ack"]') as HTMLInputElement;
    expect(box.checked).toBe(false);
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(fixture.componentInstance.ack).toBe(true);
  });

  it('is a labelled group', () => {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const group = (fixture.nativeElement as HTMLElement).querySelector('[role="group"]') as HTMLElement;
    expect(document.getElementById(group.getAttribute('aria-labelledby') ?? '') ?? group.querySelector('[id]')).not.toBeNull();
  });
});
