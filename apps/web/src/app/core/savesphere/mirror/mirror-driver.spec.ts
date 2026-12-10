import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHubResult, DesktopMirrorInitialBatch, DesktopMirrorPushPayload, DesktopMirrorPushResult } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { MirrorDriver, type MirrorBridgePort, type MirrorDriverOptions, type MirrorPayloadSource } from './mirror-driver';

const payload = (itemId: string, over: Partial<DesktopMirrorPushPayload> = {}): DesktopMirrorPushPayload => ({
  itemId, type: 'note', title: itemId, trashed: false, body: `body of ${itemId}`, tags: [], notebooks: [], collectionIds: [], created: '2026-12-09T10:00:00Z', updated: '2026-12-09T10:00:00Z', attachments: [], ...over,
});
const okPush: DesktopHubResult<DesktopMirrorPushResult> = { ok: true, result: { grants: [{ grantId: 'g1', outcome: 'written' }] } };
const failPush = (code: string): DesktopHubResult<DesktopMirrorPushResult> => ({ ok: false, error: { code, message: 'x' } });

/** A deferred answer, so a spec decides when a push ends. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(options: Partial<MirrorDriverOptions> & { push?: (p: DesktopMirrorPushPayload) => Promise<DesktopHubResult<DesktopMirrorPushResult>>; build?: (id: string) => Promise<DesktopMirrorPushPayload | null>; batches?: Array<DesktopMirrorInitialBatch | 'fail'> } = {}) {
  const pushed: string[] = [];
  const pushItem = vi.fn(async (p: DesktopMirrorPushPayload) => { pushed.push(p.itemId); return options.push ? options.push(p) : okPush; });
  const batches = [...(options.batches ?? [])];
  const initialSync = vi.fn(async (_params: { grantId: string; completedThrough?: string; limit?: number; restart?: boolean }): Promise<DesktopHubResult<DesktopMirrorInitialBatch>> => {
    const next = batches.shift();
    if (next === 'fail') return { ok: false, error: { code: 'unavailable', message: 'x' } };
    return { ok: true, result: next ?? { itemIds: [], processed: 0, total: 0, done: true } };
  });
  const bridge: MirrorBridgePort = { pushItem, initialSync };
  const build = vi.fn(options.build ?? (async (id: string) => payload(id)));
  const source: MirrorPayloadSource = { build };
  const driver = new MirrorDriver({ bridge, source, yieldToEventLoop: async () => undefined, ...options });
  return { driver, pushItem, initialSync, build, pushed };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('MirrorDriver notifications', () => {
  it('debounces: nothing is pushed before the quiet time (1500 ms), then once', async () => {
    const { driver, pushItem } = setup();
    driver.start();
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1499);
    expect(pushItem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(pushItem).toHaveBeenCalledTimes(1);
    expect(pushItem.mock.calls[0]?.[0].itemId).toBe('a');
  });

  it('coalesces repeated notifications of one item into one push, restarting the quiet time', async () => {
    const { driver, pushItem, build } = setup();
    driver.start();
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1000);
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1000);
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1499);
    expect(pushItem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(pushItem).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pushItem).toHaveBeenCalledTimes(1);
  });

  it('the debounce is injectable', async () => {
    const { driver, pushItem } = setup({ debounceMs: 10 });
    driver.start();
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(10);
    expect(pushItem).toHaveBeenCalledTimes(1);
  });

  it('never pushes before start, after stop, or for an empty id', async () => {
    const { driver, pushItem } = setup();
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(5000);
    expect(pushItem).not.toHaveBeenCalled();
    driver.start();
    driver.notifyChanged('');
    driver.notifyChanged('b');
    driver.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(pushItem).not.toHaveBeenCalled();
    expect(driver.pending).toBe(0);
    driver.notifyChanged('c');
    await vi.advanceTimersByTimeAsync(5000);
    expect(pushItem).not.toHaveBeenCalled();
  });

  it('skips an item whose payload is null (gone, a file or a vault item) and counts it', async () => {
    const { driver, pushItem } = setup({ build: async () => null });
    driver.start();
    driver.notifyChanged('a');
    await driver.drain();
    expect(pushItem).not.toHaveBeenCalled();
    expect(driver.stats.skipped).toBe(1);
    expect(driver.pending).toBe(0);
  });

  it('a trashed and a restored item are just the next payload', async () => {
    let trashed = true;
    const { driver, pushItem } = setup({ build: async (id) => payload(id, { trashed, body: trashed ? '' : 'text' }) });
    driver.start();
    driver.notifyChanged('a');
    await driver.drain();
    trashed = false;
    driver.notifyChanged('a');
    await driver.drain();
    expect(pushItem.mock.calls.map((c) => [c[0].trashed, c[0].body])).toEqual([[true, ''], [false, 'text']]);
  });
});

describe('MirrorDriver in-flight and concurrency', () => {
  it('keeps one push per item in flight: a change during a push schedules exactly one more after it', async () => {
    const gate = deferred<DesktopHubResult<DesktopMirrorPushResult>>();
    let calls = 0;
    const { driver, pushItem } = setup({ push: () => (++calls === 1 ? gate.promise : Promise.resolve(okPush)) });
    driver.start();
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1500);
    expect(pushItem).toHaveBeenCalledTimes(1);
    driver.notifyChanged('a');
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(5000);
    expect(pushItem).toHaveBeenCalledTimes(1);
    gate.resolve(okPush);
    await vi.advanceTimersByTimeAsync(1499);
    expect(pushItem).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pushItem).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pushItem).toHaveBeenCalledTimes(2);
  });

  it('runs at most two pushes at once and starts the next as one ends', async () => {
    const gates = new Map<string, ReturnType<typeof deferred<DesktopHubResult<DesktopMirrorPushResult>>>>();
    let running = 0;
    let peak = 0;
    const { driver, pushItem } = setup({
      push: async (p) => {
        running += 1; peak = Math.max(peak, running);
        const gate = deferred<DesktopHubResult<DesktopMirrorPushResult>>();
        gates.set(p.itemId, gate);
        const result = await gate.promise;
        running -= 1;
        return result;
      },
    });
    driver.start();
    for (const id of ['a', 'b', 'c', 'd']) driver.notifyChanged(id);
    await vi.advanceTimersByTimeAsync(1500);
    expect(pushItem).toHaveBeenCalledTimes(2);
    gates.get('a')?.resolve(okPush);
    await vi.advanceTimersByTimeAsync(0);
    expect(pushItem).toHaveBeenCalledTimes(3);
    gates.get('b')?.resolve(okPush);
    gates.get('c')?.resolve(okPush);
    await vi.advanceTimersByTimeAsync(0);
    expect(pushItem).toHaveBeenCalledTimes(4);
    gates.get('d')?.resolve(okPush);
    await driver.drain();
    expect(peak).toBe(2);
    expect(driver.stats.pushed).toBe(4);
  });

  it('the concurrency is injectable', async () => {
    const gates: Array<ReturnType<typeof deferred<DesktopHubResult<DesktopMirrorPushResult>>>> = [];
    const { driver, pushItem } = setup({ concurrency: 1, push: () => { const gate = deferred<DesktopHubResult<DesktopMirrorPushResult>>(); gates.push(gate); return gate.promise; } });
    driver.start();
    driver.notifyChanged('a');
    driver.notifyChanged('b');
    await vi.advanceTimersByTimeAsync(1500);
    expect(pushItem).toHaveBeenCalledTimes(1);
    gates[0]?.resolve(okPush);
    await vi.advanceTimersByTimeAsync(0);
    expect(pushItem).toHaveBeenCalledTimes(2);
    gates[1]?.resolve(okPush);
    await driver.drain();
  });
});

describe('MirrorDriver retry', () => {
  it('retries a transient failure with growing waits (1 s, 2 s, 4 s) and then succeeds', async () => {
    let calls = 0;
    const { driver, pushItem } = setup({ push: async () => (++calls <= 3 ? failPush('agent-unavailable') : okPush) });
    driver.start();
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1500);
    expect(pushItem).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(pushItem).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pushItem).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(pushItem).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4000);
    expect(pushItem).toHaveBeenCalledTimes(4);
    expect(driver.stats).toMatchObject({ pushed: 1, retries: 3, gaveUp: 0 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pushItem).toHaveBeenCalledTimes(4);
  });

  it('gives up after five tries and keeps a count; a later change starts afresh', async () => {
    const { driver, pushItem } = setup({ push: async () => failPush('unavailable') });
    driver.start();
    driver.notifyChanged('a');
    await driver.drain();
    expect(pushItem).toHaveBeenCalledTimes(5);
    expect(driver.stats).toMatchObject({ gaveUp: 1, retries: 4, pushed: 0 });
    expect(driver.pending).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(pushItem).toHaveBeenCalledTimes(5);
    driver.notifyChanged('a');
    await driver.drain();
    expect(pushItem).toHaveBeenCalledTimes(10);
    expect(driver.stats.gaveUp).toBe(2);
  });

  it('a thrown push or a failing payload build is transient too', async () => {
    let builds = 0;
    const { driver, pushItem } = setup({ build: async (id) => { if (++builds === 1) throw new Error('replica busy'); return payload(id); }, push: async () => { throw new Error('ipc'); }, maxAttempts: 3 });
    driver.start();
    driver.notifyChanged('a');
    await driver.drain();
    expect(builds).toBe(3);
    expect(pushItem).toHaveBeenCalledTimes(2);
    expect(driver.stats.gaveUp).toBe(1);
  });

  it('a refusal a retry cannot fix is not retried', async () => {
    const { driver, pushItem } = setup({ push: async () => failPush('bad-request') });
    driver.start();
    driver.notifyChanged('a');
    await driver.drain();
    expect(pushItem).toHaveBeenCalledTimes(1);
    expect(driver.stats).toMatchObject({ failed: 1, retries: 0, gaveUp: 0 });
  });

  it('a change during the retry wait pushes the newest state after the quiet time, not twice', async () => {
    let calls = 0;
    const { driver, pushItem } = setup({ push: async () => (++calls === 1 ? failPush('unavailable') : okPush) });
    driver.start();
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1500);
    expect(pushItem).toHaveBeenCalledTimes(1);
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1500);
    expect(pushItem).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pushItem).toHaveBeenCalledTimes(2);
  });
});

describe('MirrorDriver stop', () => {
  it('cancels pending timers, queued pushes and retries', async () => {
    const { driver, pushItem } = setup({ push: async () => failPush('unavailable') });
    driver.start();
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1500);
    expect(pushItem).toHaveBeenCalledTimes(1);
    driver.notifyChanged('b');
    driver.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(pushItem).toHaveBeenCalledTimes(1);
    expect(driver.isRunning).toBe(false);
  });

  it('a push in flight when stopped finishes but nothing follows it, and a restart is clean', async () => {
    const gate = deferred<DesktopHubResult<DesktopMirrorPushResult>>();
    let calls = 0;
    const { driver, pushItem } = setup({ push: () => (++calls === 1 ? gate.promise : Promise.resolve(okPush)) });
    driver.start();
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1500);
    driver.notifyChanged('a');
    driver.stop();
    gate.resolve(failPush('unavailable'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(pushItem).toHaveBeenCalledTimes(1);
    driver.start();
    driver.notifyChanged('a');
    await driver.drain();
    expect(pushItem).toHaveBeenCalledTimes(2);
  });
});

describe('MirrorDriver initial sync', () => {
  const batch = (ids: string[], done = false, processed = ids.length): DesktopMirrorInitialBatch => ({ itemIds: ids, processed, total: 5, done });

  it('asks in bounded batches, resumes each from the last id of the previous one and pushes every id', async () => {
    const { driver, initialSync, pushed } = setup({ batches: [batch(['a', 'b']), batch(['c', 'd']), batch(['e'], true)], batchLimit: 2 });
    driver.start();
    const outcome = await driver.initialSync('g1');
    expect(outcome).toBe('done');
    expect(pushed.sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(initialSync.mock.calls.map((c) => c[0])).toEqual([
      { grantId: 'g1', limit: 2 },
      { grantId: 'g1', limit: 2, completedThrough: 'b' },
      { grantId: 'g1', limit: 2, completedThrough: 'd' },
      { grantId: 'g1', limit: 2, completedThrough: 'e' },
    ]);
  });

  it('finishes when the main process says nothing is left', async () => {
    const { driver, initialSync } = setup({ batches: [{ itemIds: [], processed: 0, total: 0, done: true }] });
    driver.start();
    expect(await driver.initialSync('g1')).toBe('done');
    expect(initialSync).toHaveBeenCalledTimes(1);
  });

  it('yields to the event loop between batches', async () => {
    const yieldToEventLoop = vi.fn(async () => undefined);
    const { driver } = setup({ batches: [batch(['a']), batch(['b']), batch([], true)], yieldToEventLoop });
    driver.start();
    await driver.initialSync('g1');
    expect(yieldToEventLoop).toHaveBeenCalledTimes(2);
  });

  it('the default yield is a timer, so other work runs between batches', async () => {
    const order: string[] = [];
    const { driver } = setup({ batches: [batch(['a']), batch([], true)], yieldToEventLoop: undefined });
    driver.start();
    const done = driver.initialSync('g1').then(() => order.push('sync-done'));
    await vi.advanceTimersByTimeAsync(10);
    expect(order).toEqual(['sync-done']);
    await done;
  });

  it('skips items with a null payload and still moves the cursor past them', async () => {
    const { driver, initialSync, pushItem } = setup({ batches: [batch(['a', 'b']), batch([], true)], build: async (id) => (id === 'a' ? null : payload(id)) });
    driver.start();
    expect(await driver.initialSync('g1')).toBe('done');
    expect(pushItem).toHaveBeenCalledTimes(1);
    expect(initialSync.mock.calls[1]?.[0]).toMatchObject({ completedThrough: 'b' });
  });

  it('shares the global concurrency of two with everything else', async () => {
    let running = 0;
    let peak = 0;
    const { driver } = setup({
      batches: [batch(['a', 'b', 'c', 'd', 'e']), batch([], true)],
      push: async () => { running += 1; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 5)); running -= 1; return okPush; },
    });
    driver.start();
    const sync = driver.initialSync('g1');
    await vi.advanceTimersByTimeAsync(100);
    expect(await sync).toBe('done');
    expect(peak).toBe(2);
  });

  it('stalls at the last fully done id when an item is given up, and resumes from the journal next time', async () => {
    const { driver, initialSync } = setup({
      batches: [batch(['a', 'b', 'c'])],
      push: async (p) => (p.itemId === 'b' ? failPush('unavailable') : okPush),
      maxAttempts: 2,
    });
    driver.start();
    const outcome = driver.initialSync('g1');
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toBe('stalled');
    expect(initialSync).toHaveBeenCalledTimes(1);
    expect(driver.stats.gaveUp).toBe(1);
  });

  it('reports an error answer without pushing and never loops on a batch that does not advance', async () => {
    const failing = setup({ batches: ['fail'] });
    failing.driver.start();
    expect(await failing.driver.initialSync('g1')).toBe('error');
    expect(failing.pushItem).not.toHaveBeenCalled();
    const stuck = setup({ batches: [batch(['a']), batch(['a']), batch(['a'])] });
    stuck.driver.start();
    expect(await stuck.driver.initialSync('g1')).toBe('stalled');
    const emptyNotDone = setup({ batches: [batch([], false)] });
    emptyNotDone.driver.start();
    expect(await emptyNotDone.driver.initialSync('g1')).toBe('stalled');
  });

  it('a stop ends the loop and nothing more is asked or pushed', async () => {
    const gate = deferred<DesktopHubResult<DesktopMirrorPushResult>>();
    const { driver, initialSync, pushItem } = setup({ batches: [batch(['a']), batch(['b'], true)], push: () => gate.promise });
    driver.start();
    const outcome = driver.initialSync('g1');
    await vi.advanceTimersByTimeAsync(0);
    expect(pushItem).toHaveBeenCalledTimes(1);
    driver.stop();
    gate.resolve(okPush);
    expect(await outcome).toBe('stopped');
    expect(initialSync).toHaveBeenCalledTimes(1);
  });

  it('never runs without start, and a second call for the same grant joins the running one', async () => {
    const idle = setup({ batches: [batch(['a'], true)] });
    expect(await idle.driver.initialSync('g1')).toBe('stopped');
    expect(idle.initialSync).not.toHaveBeenCalled();
    const { driver, initialSync } = setup({ batches: [batch(['a'], true)] });
    driver.start();
    const first = driver.initialSync('g1');
    const second = driver.initialSync('g1');
    expect(second).toBe(first);
    await first;
    expect(initialSync).toHaveBeenCalledTimes(2);
  });

  it('a restart asked during a pass runs the pass again with restart: true', async () => {
    const { driver, initialSync } = setup({ batches: [batch(['a']), batch([], true), batch(['a']), batch([], true)] });
    driver.start();
    const first = driver.initialSync('g1');
    void driver.initialSync('g1', { restart: true });
    expect(await first).toBe('done');
    const restarted = initialSync.mock.calls.filter((c) => c[0].restart === true);
    expect(restarted).toHaveLength(1);
    expect(initialSync.mock.calls.at(-1)?.[0]).not.toHaveProperty('restart');
  });

  it('rescanAll restarts every grant in turn', async () => {
    const { driver, initialSync } = setup({ batches: [batch([], true), batch([], true)] });
    driver.start();
    await driver.rescanAll(['g1', 'g2']);
    expect(initialSync.mock.calls.map((c) => [c[0].grantId, c[0].restart])).toEqual([['g1', true], ['g2', true]]);
  });

  it('an item changed during the initial pass is not pushed twice before its quiet time', async () => {
    const { driver, pushItem } = setup({ batches: [batch(['a']), batch([], true)] });
    driver.start();
    await driver.initialSync('g1');
    expect(pushItem).toHaveBeenCalledTimes(1);
    driver.notifyChanged('a');
    await vi.advanceTimersByTimeAsync(1499);
    expect(pushItem).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pushItem).toHaveBeenCalledTimes(2);
  });
});
