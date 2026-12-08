import { describe, expect, it } from 'vitest';
import type { DrainOptions, DrainResult } from './runner';
import { blockOfLastRun, createCaptureUploadJob, createUploadRequester, drainResultOfLastRun, parseCaptureUploadStatus, type CaptureUploadJobPort, type CaptureUploadLastRun } from './upload-job';

const idle = { scheduled: false, running: false, foreground: false, lastRun: null };
const SENT: DrainResult = { sent: 1, failed: 0, retrying: 0, blocked: null, nextWakeAt: null };
const lastRun = (over: Partial<CaptureUploadLastRun> = {}): CaptureUploadLastRun => ({ at: 1, outcome: 'idle', block: null, uploaded: 0, failed: 0, retrying: 0, ...over });

function fakePort(status: unknown = idle) {
  const calls: string[] = [];
  let heldBy: 'worker' | 'foreground' | null = null;
  const port: CaptureUploadJobPort = {
    schedule: async () => { calls.push('schedule'); },
    cancel: async () => { calls.push('cancel'); },
    status: async () => { calls.push('status'); return status; },
    beginForeground: async () => { calls.push('begin'); if (heldBy === 'worker') return false; heldBy = 'foreground'; return true; },
    endForeground: async () => { calls.push('end'); if (heldBy === 'foreground') heldBy = null; },
  };
  return { port, calls, hold: (who: 'worker' | null) => { heldBy = who; } };
}

describe('the capture upload job status', () => {
  it('reads only the closed shape the Kotlin side writes', () => {
    expect(parseCaptureUploadStatus({ scheduled: true, running: false, foreground: false, lastRun: { at: 5, outcome: 'blocked', block: 'device-refused', uploaded: 1, failed: 0, retrying: 2 } })).toEqual({
      scheduled: true, running: false, foreground: false, lastRun: { at: 5, outcome: 'blocked', block: 'device-refused', uploaded: 1, failed: 0, retrying: 2 },
    });
    expect(parseCaptureUploadStatus({ scheduled: false, running: true, foreground: false, lastRun: null })?.running).toBe(true);
    for (const bad of [null, 'x', [], {}, { scheduled: 1, running: false, foreground: false }, { scheduled: true, running: false }]) expect(parseCaptureUploadStatus(bad)).toBeNull();
    // A last run that is not the closed shape is dropped, not trusted.
    expect(parseCaptureUploadStatus({ scheduled: false, running: false, foreground: false, lastRun: { at: 1, outcome: 'surprise' } })?.lastRun).toBeNull();
    expect(parseCaptureUploadStatus({ scheduled: false, running: false, foreground: false, lastRun: { at: 1, outcome: 'idle', uploaded: -4, failed: 'x' } })?.lastRun).toMatchObject({ uploaded: 0, failed: 0 });
  });

  it('turns a blocked run into the screen vocabulary and nothing else', () => {
    expect(blockOfLastRun(lastRun({ outcome: 'blocked', block: 'category-off' }))).toBe('category-off');
    expect(blockOfLastRun(lastRun({ outcome: 'blocked', block: 'hub-unavailable' }))).toBe('hub-unavailable');
    expect(blockOfLastRun(lastRun({ outcome: 'no-target', block: 'not-enrolled' }))).toBe('not-enrolled');
    expect(blockOfLastRun(lastRun({ outcome: 'blocked', block: 'made-up' }))).toBeNull();
    expect(blockOfLastRun(lastRun({ outcome: 'uploaded' }))).toBeNull();
    expect(blockOfLastRun(null)).toBeNull();
    expect(drainResultOfLastRun(lastRun({ outcome: 'blocked', block: 'device-refused' }))).toEqual({ sent: 0, failed: 0, retrying: 0, blocked: 'device-refused', nextWakeAt: null });
    expect(drainResultOfLastRun(lastRun())).toBeNull();
  });
});

describe('the capture upload job handle', () => {
  it('keeps "is the worker uploading" from the last status and never throws', async () => {
    const { port } = fakePort({ ...idle, running: true });
    const job = createCaptureUploadJob(port);
    expect(job.isWorkerRunning()).toBe(false);
    expect((await job.refresh())?.running).toBe(true);
    expect(job.isWorkerRunning()).toBe(true);
    const broken = createCaptureUploadJob({ ...port, status: async () => { throw new Error('bridge'); }, schedule: () => { throw new Error('no module'); } });
    expect(await broken.refresh()).toBeNull();
    expect(await broken.schedule()).toBe(false);
  });

  it('has no job without the native module: nothing schedules and the foreground drain owns the queue', async () => {
    const job = createCaptureUploadJob(null);
    expect(job.available).toBe(false);
    expect(await job.schedule()).toBe(false);
    expect(await job.refresh()).toBeNull();
    expect(await job.beginForeground()).toBe(true);
    await job.endForeground();
  });

  it('refuses the foreground drain while the worker holds the queue, and does not upload beside a bridge it cannot ask', async () => {
    const { port, hold } = fakePort();
    const job = createCaptureUploadJob(port);
    hold('worker');
    expect(await job.beginForeground()).toBe(false);
    expect(job.isWorkerRunning()).toBe(true);
    hold(null);
    expect(await job.beginForeground()).toBe(true);
    const broken = createCaptureUploadJob({ ...port, beginForeground: async () => { throw new Error('bridge'); } });
    expect(await broken.beginForeground()).toBe(false);
  });
});

describe('requesting a capture upload', () => {
  function setup(over: { status?: unknown; gate?: () => Promise<null | 'not-enrolled' | 'category-off'>; foreground?: (options?: DrainOptions) => Promise<DrainResult | null>; port?: boolean } = {}) {
    const fake = fakePort(over.status);
    const foregroundCalls: (DrainOptions | undefined)[] = [];
    const request = createUploadRequester({
      job: createCaptureUploadJob(over.port === false ? null : fake.port),
      gate: over.gate ?? (async () => null),
      foreground: over.foreground ?? (async (options) => { foregroundCalls.push(options); return SENT; }),
    });
    return { request, calls: fake.calls, foregroundCalls };
  }

  it('an automatic request schedules the job and never starts the foreground drain', async () => {
    const { request, calls, foregroundCalls } = setup();
    expect(await request()).toBeNull();
    expect(calls).toContain('schedule');
    expect(foregroundCalls).toEqual([]);
  });

  it('an automatic request answers why the last job run stopped, in the screen vocabulary', async () => {
    const { request } = setup({ status: { ...idle, lastRun: lastRun({ outcome: 'blocked', block: 'device-refused' }) } });
    expect(await request()).toEqual({ sent: 0, failed: 0, retrying: 0, blocked: 'device-refused', nextWakeAt: null });
  });

  it('Upload now takes the foreground drain, then asks the job to look again so a waiting capture is woken', async () => {
    const { request, calls, foregroundCalls } = setup();
    expect(await request({ force: true })).toBe(SENT);
    expect(foregroundCalls).toEqual([{ force: true }]);
    expect(calls.filter(call => call === 'schedule')).toHaveLength(1);
    expect(calls.indexOf('schedule')).toBeGreaterThan(calls.indexOf('status'));
  });

  it('with no job the foreground drain is the uploader for every request', async () => {
    const { request, foregroundCalls } = setup({ port: false });
    expect(await request()).toBe(SENT);
    expect(foregroundCalls).toEqual([undefined]);
  });

  it('a job that cannot be scheduled falls back to the foreground drain', async () => {
    const fake = fakePort();
    const foregroundCalls: unknown[] = [];
    const request = createUploadRequester({ job: createCaptureUploadJob({ ...fake.port, schedule: async () => { throw new Error('no work manager'); } }), gate: async () => null, foreground: async (options) => { foregroundCalls.push(options); return SENT; } });
    expect(await request()).toBe(SENT);
    expect(foregroundCalls).toHaveLength(1);
  });

  it('a blocked phone (not connected, SaveSphere off) schedules nothing and starts nothing', async () => {
    const { request, calls, foregroundCalls } = setup({ gate: async () => 'category-off' });
    expect(await request()).toEqual({ sent: 0, failed: 0, retrying: 0, blocked: 'category-off', nextWakeAt: null });
    expect(await request({ force: true })).toMatchObject({ blocked: 'category-off' });
    expect(calls).toEqual([]);
    expect(foregroundCalls).toEqual([]);
  });
});
