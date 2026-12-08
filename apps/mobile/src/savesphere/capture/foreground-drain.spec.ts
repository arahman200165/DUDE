import { describe, expect, it } from 'vitest';
import { createForegroundDrain } from './foreground-drain';
import type { DrainResult } from './runner';

const RESULT: DrainResult = { sent: 1, failed: 0, retrying: 0, blocked: null, nextWakeAt: null };

describe('the foreground drain seam', () => {
  it('runs the runner and answers its result, passing the options through', async () => {
    const calls: unknown[] = [];
    const drain = createForegroundDrain({ runner: { drain: async (options) => { calls.push(options); return RESULT; }, abort: () => undefined } });
    expect(await drain.start({ force: true })).toBe(RESULT);
    expect(calls).toEqual([{ force: true }]);
  });

  it('starts nothing while another uploader owns the directory (the Milestone 903 gate)', async () => {
    let owner: 'foreground' | 'worker' = 'worker';
    let started = 0;
    const drain = createForegroundDrain({ runner: { drain: async () => { started += 1; return RESULT; }, abort: () => undefined }, allowed: () => owner === 'foreground' });
    expect(await drain.start()).toBeNull();
    expect(started).toBe(0);
    owner = 'foreground';
    expect(await drain.start()).toBe(RESULT);
    expect(started).toBe(1);
  });

  it('is allowed by default, aborts the runner and survives a runner that throws', async () => {
    let aborted = 0;
    const drain = createForegroundDrain({ runner: { drain: async () => { throw new Error('boom /private/path'); }, abort: () => { aborted += 1; } } });
    expect(await drain.start()).toBeNull();
    drain.abort();
    expect(aborted).toBe(1);
  });
});
