import { ApplicationInitStatus } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { PLATFORM_BRIDGE } from '../../platform/platform-bridge.adapter';
import { fakeElectronBridge } from '../../platform/testing/fake-electron-bridge';
import { provideSaveSphereEditorSessions } from './editor-session.lazy';
import { fakeEditorBridge } from './editor-session.spec-helper';

async function boot(bridge: unknown, schedule: (callback: () => void, timeout: number) => void) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [{ provide: PLATFORM_BRIDGE, useValue: { get: () => bridge } }, provideSaveSphereEditorSessions(schedule)] });
  await TestBed.inject(ApplicationInitStatus).donePromise;
}

describe('provideSaveSphereEditorSessions', () => {
  it('schedules nothing and loads nothing where the bridge has no savesphereEditor (Pages, web, Hub web, older desktops)', async () => {
    const schedule = vi.fn();
    await boot(undefined, schedule);
    await boot(fakeElectronBridge(), schedule);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('where the bridge has it, only schedules (idle, 3 s ceiling) and starts the service when the browser says so', async () => {
    const editor = fakeEditorBridge();
    let run: (() => void) | undefined;
    const schedule = vi.fn((callback: () => void, _timeout: number) => { run = callback; });
    await boot(fakeElectronBridge({ savesphereEditor: editor }), schedule);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule.mock.calls[0]?.[1]).toBe(3000);
    expect(editor.status).not.toHaveBeenCalled();
    run?.();
    await vi.waitFor(() => expect(editor.status).toHaveBeenCalledTimes(1));
    expect(editor.listenerCount).toBe(2);
  });
});
