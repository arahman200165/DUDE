import 'fake-indexeddb/auto';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubAdminError } from '../hub/hub-admin.port';
import { HUB_ADMIN } from '../hub/hub-admin.token';
import { PlatformService } from '../platform/platform.service';
import { HubOwnerSession } from '../../shell/settings/sections/hub/hub-owner-session.service';
import { fakeHubAdmin } from '../../shell/hub/fake-hub-admin.spec-helper';
import { SAVESPHERE_CAPTURE_DB_NAME } from '../savesphere/savesphere-capture-queue-store';
import { CAPTURE_QUEUE_CONTROL } from '../savesphere/savesphere-capture-queue';
import { CAPTURE_EXPORT_SAVER, SaveSphereCaptureGuard } from '../savesphere/savesphere-capture-sign-out.service';
import { fakeCaptureQueueControl, queueEntry } from '../savesphere/testing/fake-capture-queue-control';
import { HubSignOutCancelled, HubWebSignOut } from './hub-web-sign-out.service';

/**
 * Destructive-Action Contract for the Hub web sign-out with unsent captures (32-SS3, Milestone 900 part B; PD-187, PD-053 amended). Deleting the capture queue is two steps: the warning (the PREVIEW:
 * count and states, nothing changes) and the explicit confirm (the consent line plus its own button, never focused first). Specs: (1) the warning runs BEFORE the sign-out request and a Cancel
 * leaves the session, the queue and its database alone; (2) Export never deletes; (3) the confirm deletes the queue only after the Hub accepted the sign-out and BEFORE the origin wipe; (4) the origin wipe never deletes
 * the capture database when the warning has not run and captures are waiting; (5) an empty queue signs out as before. Class: `database-write` (`CAPTURE_QUEUE_DISCARD_CONSEQUENCE_CLASS`).
 */
@Component({ template: '' })
class Blank {}

const flush = async (): Promise<void> => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };

describe('Hub web sign-out with unsent captures', () => {
  let deleted: string[];
  let order: string[];

  async function setup(entries = [queueEntry('a'), queueEntry('b', 'failed')]) {
    TestBed.resetTestingModule();
    deleted = [];
    order = [];
    const fake = fakeCaptureQueueControl(entries, []);
    fake.control.wipe.mockImplementation(async () => { order.push('queue-wipe'); fake.entries.set([]); });
    const admin = fakeHubAdmin();
    admin.signOut.mockImplementation(async () => { order.push('server-sign-out'); return { ok: true }; });
    const realDelete = indexedDB.deleteDatabase.bind(indexedDB);
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation((name: string) => {
      deleted.push(name);
      order.push(`idb-delete:${name}`);
      return realDelete(name);
    });
    // Databases that exist so the wipe has something to find.
    for (const name of ['dude-devtools:v1:history', SAVESPHERE_CAPTURE_DB_NAME]) await new Promise<void>((resolve) => { const request = indexedDB.open(name, 1); request.onsuccess = () => { request.result.close(); resolve(); }; });
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: '**', component: Blank }]),
        { provide: CAPTURE_QUEUE_CONTROL, useValue: fake.control },
        { provide: CAPTURE_EXPORT_SAVER, useValue: vi.fn() },
        { provide: HUB_ADMIN, useValue: admin },
        { provide: PlatformService, useValue: { hostKind: 'hub-web' } },
      ],
    });
    return { ...fake, admin, guard: TestBed.inject(SaveSphereCaptureGuard), signOut: TestBed.inject(HubWebSignOut), session: TestBed.inject(HubOwnerSession) };
  }

  beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());

  it('the warning comes before the sign-out request, and Cancel changes nothing', async () => {
    const { signOut, guard, control, admin } = await setup();
    const result = signOut.request(() => admin.signOut());
    await flush();
    expect(guard.prompt()).toMatchObject({ type: 'warning', kind: 'sign-out', summary: { count: 2, waiting: 1, failed: 1 } });
    expect(admin.signOut).not.toHaveBeenCalled();
    guard.cancel();
    await expect(result).rejects.toBeInstanceOf(HubSignOutCancelled);
    expect(admin.signOut).not.toHaveBeenCalled();
    expect(control.wipe).not.toHaveBeenCalled();
    expect(deleted).not.toContain(SAVESPHERE_CAPTURE_DB_NAME);
  });

  it('Cancel keeps the owner signed in on the settings gate (no sign-in form, no wipe, no navigation)', async () => {
    const { session, guard, admin, control } = await setup();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl');
    session.owner.set({ signedIn: true, ownerDisplayName: 'Owner', expiresAt: null });
    const pending = session.signOut();
    await flush();
    guard.cancel();
    await pending;
    expect(session.signedIn()).toBe(true);
    expect(session.error()).toBeNull();
    expect(session.busy()).toBe(false);
    expect(admin.signOut).not.toHaveBeenCalled();
    expect(control.wipe).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('Export as a file never deletes anything', async () => {
    const { signOut, guard, control, admin } = await setup();
    void signOut.request(() => admin.signOut());
    await flush();
    await guard.exportQueue();
    expect(control.wipe).not.toHaveBeenCalled();
    expect(admin.signOut).not.toHaveBeenCalled();
    expect(deleted).not.toContain(SAVESPHERE_CAPTURE_DB_NAME);
  });

  it('the confirm needs the consent line; the queue is wiped after the Hub accepted the sign-out and before the origin wipe', async () => {
    const { signOut, guard, control, admin } = await setup();
    const request = signOut.request(() => admin.signOut());
    await flush();
    guard.confirm();
    await flush();
    expect(admin.signOut).not.toHaveBeenCalled();
    guard.setConsent(true);
    guard.confirm();
    await request;
    expect(order).toEqual(['server-sign-out']);
    expect(control.wipe).not.toHaveBeenCalled();
    void signOut.completeSignOut();
    await vi.waitFor(() => expect(deleted).toContain(SAVESPHERE_CAPTURE_DB_NAME));
    expect(control.wipe).toHaveBeenCalledTimes(1);
    expect(order.indexOf('queue-wipe')).toBeGreaterThan(order.indexOf('server-sign-out'));
    expect(order.indexOf('queue-wipe')).toBeLessThan(order.indexOf(`idb-delete:${SAVESPHERE_CAPTURE_DB_NAME}`));
  });

  it('a refused sign-out request loses nothing even after the confirm', async () => {
    const { signOut, guard, control, admin } = await setup();
    admin.signOut.mockRejectedValueOnce(new HubAdminError('network', 'down'));
    const request = signOut.request(() => admin.signOut());
    await flush();
    guard.setConsent(true);
    guard.confirm();
    await expect(request).rejects.toBeInstanceOf(HubAdminError);
    expect(control.wipe).not.toHaveBeenCalled();
    expect(deleted).not.toContain(SAVESPHERE_CAPTURE_DB_NAME);
  });

  it('completeSignOut without the warning never deletes the capture database while captures are waiting', async () => {
    const { signOut, control } = await setup();
    void signOut.completeSignOut();
    await vi.waitFor(() => expect(deleted).toContain('dude-devtools:v1:history'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(deleted).not.toContain(SAVESPHERE_CAPTURE_DB_NAME);
    expect(control.wipe).not.toHaveBeenCalled();
  });

  it('an empty queue signs out with no prompt and its database goes with the rest', async () => {
    const { signOut, guard, admin } = await setup([]);
    await signOut.request(() => admin.signOut());
    expect(guard.prompt().type).toBe('closed');
    void signOut.completeSignOut();
    await vi.waitFor(() => expect(deleted).toContain(SAVESPHERE_CAPTURE_DB_NAME));
  });
});
