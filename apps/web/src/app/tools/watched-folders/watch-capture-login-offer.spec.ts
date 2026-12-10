import { describe, expect, it } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { WatchCaptureLoginOffer } from '../../core/savesphere/savesphere-watch-capture-login.service';
import { byId, captureStatus, click, setupPanel, settle } from './watch-capture.spec-helper';

const capturing = { capture: { enabled: true, include: [], exclude: [], maxFileBytes: 1024 ** 3 }, captureStatus: captureStatus() };

describe('Start at login offer (watched-folder capture)', () => {
  it('offers once a folder captures, and changes nothing by itself', async () => {
    const { el, setLaunchOnLogin } = await setupPanel({ folder: capturing });
    expect(byId(el, 'watch-login-offer')?.textContent).toContain('Catch up on changes when you sign in?');
    expect(byId(el, 'watch-login-offer')?.textContent).toContain('Start DUDE-DevTools when I sign in');
    expect(setLaunchOnLogin).not.toHaveBeenCalled();
  });

  it('is not shown before any folder captures', async () => {
    const { el } = await setupPanel();
    expect(byId(el, 'watch-login-offer')).toBeNull();
  });

  it('is not shown when the setting is already on or the build cannot register', async () => {
    expect(byId((await setupPanel({ folder: capturing, suggestion: { supported: true, enabled: true, suggest: false } })).el, 'watch-login-offer')).toBeNull();
    expect(byId((await setupPanel({ folder: capturing, suggestion: { supported: false, enabled: false, suggest: false } })).el, 'watch-login-offer')).toBeNull();
  });

  it('Turn on uses the existing launch-on-login setting once and then goes away', async () => {
    const t = await setupPanel({ folder: capturing });
    t.watch.suggestStartAtLogin.mockResolvedValue({ ok: true, value: { supported: true, enabled: true, suggest: false } });
    const button = byId(t.el, 'watch-login-turn-on') as HTMLButtonElement;
    button.click();
    button.click();
    await settle(t.fixture);
    expect(t.setLaunchOnLogin).toHaveBeenCalledTimes(1);
    expect(t.setLaunchOnLogin).toHaveBeenCalledWith(true);
    expect(byId(t.el, 'watch-login-offer')).toBeNull();
  });

  it('a refusal is said and the offer stays', async () => {
    const t = await setupPanel({ folder: capturing, setLaunchOnLogin: async () => ({ ok: false }) });
    click(byId(t.el, 'watch-login-turn-on'));
    await settle(t.fixture);
    expect(byId(t.el, 'watch-login-error')?.textContent).toContain('did not allow');
    expect(byId(t.el, 'watch-login-offer')).not.toBeNull();
  });

  it('Not now is remembered on this device and never changes the setting', async () => {
    const t = await setupPanel({ folder: capturing });
    click(byId(t.el, 'watch-login-not-now'));
    await settle(t.fixture);
    expect(byId(t.el, 'watch-login-offer')).toBeNull();
    expect(t.setLaunchOnLogin).not.toHaveBeenCalled();
    expect(TestBed.inject(WatchCaptureLoginOffer).dismissed()).toBe(true);
    TestBed.resetTestingModule();
    const again = await setupPanel({ folder: capturing, keepStorage: true });
    expect(byId(again.el, 'watch-login-offer')).toBeNull();
  });

  it('appears after the first folder is turned on', async () => {
    const t = await setupPanel();
    click(byId(t.el, 'watch-capture-open-setup'));
    t.fixture.detectChanges();
    click(byId(t.el, 'watch-capture-enable'));
    await settle(t.fixture);
    expect(byId(t.el, 'watch-login-offer')).not.toBeNull();
    expect(t.setLaunchOnLogin).not.toHaveBeenCalled();
  });
});
