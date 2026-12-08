import { TestBed } from '@angular/core/testing';
import { unzipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPTURE_QUEUE_CONTROL } from './savesphere-capture-queue';
import { CAPTURE_EXPORT_SAVER, SaveSphereCaptureGuard } from './savesphere-capture-sign-out.service';
import { fakeCaptureQueueControl, queueEntry } from './testing/fake-capture-queue-control';

const content = { draft: { idempotencyKey: 'k1', channel: 'quick' as const, clientAt: '2026-12-08T10:00:00.000Z', text: 'hello' }, files: [] };

function setup(entries = [queueEntry('a'), queueEntry('b', 'failed')], withControl = true) {
  const fake = fakeCaptureQueueControl(entries, [content]);
  const saver = vi.fn<(bytes: Uint8Array, name: string) => void>();
  TestBed.configureTestingModule({ providers: [{ provide: CAPTURE_QUEUE_CONTROL, useValue: withControl ? fake.control : null }, { provide: CAPTURE_EXPORT_SAVER, useValue: saver }] });
  return { ...fake, saver, guard: TestBed.inject(SaveSphereCaptureGuard) };
}

const flush = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); };

describe('SaveSphereCaptureGuard: sign-out', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('lets a build with no queue sign out without a prompt', async () => {
    const { guard } = setup([], false);
    expect(await guard.confirmSignOut()).toBe(true);
    expect(guard.prompt().type).toBe('closed');
    expect(await guard.prepareWipe()).toEqual({ keepQueue: false });
  });

  it('shows no dialog for an empty queue', async () => {
    const { guard, control } = setup([]);
    expect(await guard.confirmSignOut()).toBe(true);
    expect(control.refresh).toHaveBeenCalled();
    expect(guard.prompt().type).toBe('closed');
  });

  it('warns for a non-empty queue with the count and the states, and waits for a decision', async () => {
    const { guard } = setup();
    let settled: boolean | undefined;
    void guard.confirmSignOut().then((value) => { settled = value; });
    await flush();
    expect(settled).toBeUndefined();
    expect(guard.prompt()).toMatchObject({ type: 'warning', kind: 'sign-out', summary: { count: 2, waiting: 1, failed: 1 }, consent: false });
  });

  it('Cancel leaves the queue and the session as they are', async () => {
    const { guard, control } = setup();
    const answer = guard.confirmSignOut();
    await flush();
    guard.cancel();
    expect(await answer).toBe(false);
    expect(guard.prompt().type).toBe('closed');
    expect(control.wipe).not.toHaveBeenCalled();
    // A later sign-out path that skipped the warning must not delete the queue either.
    expect(await guard.prepareWipe()).toEqual({ keepQueue: true });
    expect(control.wipe).not.toHaveBeenCalled();
  });

  it('Export as a file saves one unencrypted ZIP, deletes nothing and keeps the prompt open', async () => {
    const { guard, control, saver } = setup();
    void guard.confirmSignOut();
    await flush();
    await guard.exportQueue();
    expect(control.readAll).toHaveBeenCalledTimes(1);
    expect(saver).toHaveBeenCalledTimes(1);
    const [bytes, name] = saver.mock.calls[0]!;
    expect(name).toMatch(/^savesphere-unsent-captures-\d{8}-\d{4}\.zip$/);
    expect(Object.keys(unzipSync(bytes))).toContain('captures.json');
    expect(control.wipe).not.toHaveBeenCalled();
    expect(guard.prompt()).toMatchObject({ type: 'warning', exported: true, exporting: false });
  });

  it('a failed export says so, deletes nothing and leaves the choice open', async () => {
    const { guard, control, saver } = setup();
    control.readAll.mockRejectedValueOnce(new Error('boom'));
    void guard.confirmSignOut();
    await flush();
    await guard.exportQueue();
    expect(saver).not.toHaveBeenCalled();
    expect(control.wipe).not.toHaveBeenCalled();
    expect(guard.prompt()).toMatchObject({ type: 'warning', exported: false, error: expect.any(String) });
  });

  it('confirming needs the consent line; then the sign-out may go on but the queue is deleted only by prepareWipe', async () => {
    const { guard, control, calls } = setup();
    let settled: boolean | undefined;
    void guard.confirmSignOut().then((value) => { settled = value; });
    await flush();
    guard.confirm();
    await flush();
    expect(settled).toBeUndefined();
    guard.setConsent(true);
    guard.confirm();
    await flush();
    expect(settled).toBe(true);
    expect(guard.prompt().type).toBe('closed');
    expect(control.wipe).not.toHaveBeenCalled();
    expect(await guard.prepareWipe()).toEqual({ keepQueue: false });
    expect(control.wipe).toHaveBeenCalledTimes(1);
    expect(calls.indexOf('wipe')).toBeGreaterThan(calls.lastIndexOf('refresh'));
    // The decision is spent: a later sign-out is warned about again.
    expect(await guard.prepareWipe()).toEqual({ keepQueue: false });
    expect(control.wipe).toHaveBeenCalledTimes(1);
  });

  it('does not stack a second warning on an open one', async () => {
    const { guard } = setup();
    void guard.confirmSignOut();
    await flush();
    expect(await guard.confirmSignOut()).toBe(false);
  });
});

describe('SaveSphereCaptureGuard: another account\'s captures', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('opens the other-owner prompt when the queue is held, and Decide later keeps everything', async () => {
    const { guard, control, ownerConflict } = setup();
    ownerConflict.set(true);
    TestBed.tick();
    expect(guard.prompt()).toMatchObject({ type: 'warning', kind: 'other-owner', summary: { count: 2 } });
    guard.cancel();
    TestBed.tick();
    expect(guard.prompt().type).toBe('closed');
    expect(control.wipe).not.toHaveBeenCalled();
    expect(control.resumeAfterOwnerChange).not.toHaveBeenCalled();
  });

  it('Discard needs the consent line, then wipes and resumes for the new owner, in that order', async () => {
    const { guard, control, ownerConflict, calls } = setup();
    ownerConflict.set(true);
    TestBed.tick();
    guard.confirm();
    expect(control.wipe).not.toHaveBeenCalled();
    guard.setConsent(true);
    guard.confirm();
    await vi.waitFor(() => expect(control.resumeAfterOwnerChange).toHaveBeenCalledTimes(1));
    expect(calls.filter((call) => call !== 'refresh')).toEqual(['wipe', 'resume']);
  });

  it('can export the other account\'s captures before choosing', async () => {
    const { guard, control, ownerConflict, saver } = setup();
    ownerConflict.set(true);
    TestBed.tick();
    await guard.exportQueue();
    expect(saver).toHaveBeenCalledTimes(1);
    expect(control.wipe).not.toHaveBeenCalled();
  });
});
