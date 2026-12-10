import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { EMPLOYER_REMINDER_TEXT, employerReminderRequired } from './savesphere-work-device';
import { WorkDeviceService } from './savesphere-work-device.service';

describe('employerReminderRequired (PD-193)', () => {
  it('is required for every feature on a Work device', () => {
    for (const feature of ['watched-folders', 'mirror', 'graph'] as const) expect(employerReminderRequired(feature, { workDevice: true })).toBe(true);
  });

  it('is not required for folders or the mirror on a personal device', () => {
    expect(employerReminderRequired('watched-folders', { workDevice: false })).toBe(false);
    expect(employerReminderRequired('mirror', { workDevice: false })).toBe(false);
  });

  it('is required for Graph whenever the authority can reach a work or school account, whatever the device says', () => {
    expect(employerReminderRequired('graph', { workDevice: false, authority: 'organizations' })).toBe(true);
    expect(employerReminderRequired('graph', { workDevice: false, authority: 'common' })).toBe(true);
    expect(employerReminderRequired('graph', { workDevice: false })).toBe(true);
    expect(employerReminderRequired('graph', { workDevice: false, authority: 'consumers' })).toBe(false);
  });

  it('has fixed words for each feature', () => {
    expect(Object.keys(EMPLOYER_REMINDER_TEXT).sort()).toEqual(['graph', 'mirror', 'watched-folders']);
  });
});

describe('WorkDeviceService', () => {
  beforeEach(() => { localStorage.clear(); TestBed.resetTestingModule(); });

  it('is off by default and leaves nothing in storage', () => {
    expect(TestBed.inject(WorkDeviceService).enabled()).toBe(false);
    expect(localStorage.getItem('dude-devtools:v1:__device__:workDevice')).toBeNull();
  });

  it('persists the choice for this device under the device-scoped key', () => {
    const service = TestBed.inject(WorkDeviceService);
    service.enabled.set(true);
    TestBed.tick();
    expect(localStorage.getItem('dude-devtools:v1:__device__:workDevice')).toBe('true');
  });
});
