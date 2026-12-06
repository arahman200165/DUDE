import { TestBed } from '@angular/core/testing';
import { Router, provideRouter, type Routes } from '@angular/router';
import { describe, expect, it } from 'vitest';
import { PlatformService } from '../platform/platform.service';
import { createDesktopSaveSphere } from './desktop-savesphere.adapter';
import { saveSphereAvailableMatch } from './savesphere-guards';
import { SAVESPHERE, selectSaveSpherePort } from './savesphere.token';
import { createFakeSaveSpherePort } from './testing/fake-savesphere-port';
import { createUnavailableSaveSphere } from './unavailable-savesphere.adapter';
import { SaveSphereError } from './savesphere.port';

describe('SaveSphere port provider (shell exception #15)', () => {
  it('is real on Hub web; a desktop without the replica bridge, Pages and standalone report unavailable', () => {
    const hubWeb = createFakeSaveSpherePort();
    expect(selectSaveSpherePort('hub-web', () => hubWeb)).toBe(hubWeb);
    for (const host of ['desktop', 'web-standalone'] as const) {
      const port = selectSaveSpherePort(host, () => hubWeb);
      expect(port.available, host).toBe(false);
      expect(port).not.toBe(hubWeb);
    }
    expect(selectSaveSpherePort('desktop', () => hubWeb).kind).toBe('desktop');
    expect(selectSaveSpherePort('web-standalone', () => hubWeb).kind).toBe('unavailable');
  });

  it('answers every call on an unavailable host with an unavailable error and never touches a network', async () => {
    for (const port of [createUnavailableSaveSphere(), createDesktopSaveSphere({ bridge: () => undefined })]) {
      await expect(port.listItems()).rejects.toMatchObject({ name: 'SaveSphereError', kind: 'unavailable' });
      await expect(port.createItem({ type: 'note' })).rejects.toBeInstanceOf(SaveSphereError);
      await expect(port.getItem('a')).rejects.toMatchObject({ kind: 'unavailable' });
      // History is online-only on every platform (PD-170): neither adapter reaches for it.
      await expect(port.history('a')).rejects.toMatchObject({ kind: 'unavailable' });
      await expect(port.compareVersions('a', 'doc.1', 'current')).rejects.toMatchObject({ kind: 'unavailable' });
      await expect(port.restoreVersion('a', 'doc.1')).rejects.toMatchObject({ kind: 'unavailable' });
      await expect(port.getHistorySettings()).rejects.toMatchObject({ kind: 'unavailable' });
      await expect(port.setHistorySettings({ keepAllDays: 90, dailyUntilDays: 365 })).rejects.toMatchObject({ kind: 'unavailable' });
    }
  });

  it('resolves through the injection token by host kind', () => {
    const configure = (hostKind: string): void => {
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({ providers: [{ provide: PlatformService, useValue: { hostKind } }] });
    };
    configure('web-standalone');
    expect(TestBed.inject(SAVESPHERE).available).toBe(false);
    configure('desktop');
    expect(TestBed.inject(SAVESPHERE).available).toBe(false);
    // Hub web builds the real adapter lazily: no client is loaded until a call is made.
    configure('hub-web');
    const port = TestBed.inject(SAVESPHERE);
    expect(port).toMatchObject({ kind: 'hub-web', available: true });
  });

  it('keeps the routes out of the table where the port is unavailable (canMatch false) and in where it is available', async () => {
    const routes: Routes = [{ path: 'savesphere', canMatch: [saveSphereAvailableMatch], children: [] }];
    for (const [available, matches] of [[false, false], [true, true]] as const) {
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({ providers: [provideRouter(routes), { provide: SAVESPHERE, useValue: createFakeSaveSpherePort({ available }) }] });
      const router = TestBed.inject(Router);
      const result = await router.navigateByUrl('/savesphere').then((ok) => ok, () => false);
      expect(result, `available=${available}`).toBe(matches);
    }
  });

  it('waits for a desktop to learn its replica status before the route matches (hard navigation)', async () => {
    let learned: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => { learned = resolve; });
    const port = createFakeSaveSpherePort({ available: false, ready });
    Object.defineProperty(port, 'available', { get: () => available, configurable: true });
    let available = false;
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [provideRouter([{ path: 'savesphere', canMatch: [saveSphereAvailableMatch], children: [] }]), { provide: SAVESPHERE, useValue: port }] });
    const navigation = TestBed.inject(Router).navigateByUrl('/savesphere').then((ok) => ok, () => false);
    available = true;
    learned();
    expect(await navigation).toBe(true);
  });
});
