import { describe, expect, it } from 'vitest';
import { BACKOFF_CAP_MS, GraphThrottle, HOUR_MS, MINUTE_MS, ThrottleYield, backoffDelayMs, createPacer, estimateFetch } from './graph-throttle.js';

/**
 * The pure pacing of the Graph importers (32-SS3, Milestone 918, PD-197): the sliding-window limiter (120 requests a minute, 400 an hour, a minimum gap, jitter that only ever adds), the exponential backoff,
 * the duration estimate and the paced `fetch`. Everything runs on an injected clock.
 */
function clockAt(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; }, set: (t: number) => { now = t; } };
}

describe('the sliding-window limiter', () => {
  it('allows 120 requests in a minute and makes the 121st wait for the first to leave the window', () => {
    const clock = clockAt();
    const throttle = new GraphThrottle({ now: clock.now, minGapMs: 0, jitterMs: 0 });
    const start = clock.now();
    for (let i = 0; i < 120; i += 1) { expect(throttle.waitMs()).toBe(0); throttle.record(clock.now()); }
    expect(throttle.waitMs()).toBe(MINUTE_MS);
    clock.advance(MINUTE_MS - 1);
    expect(throttle.waitMs()).toBe(1);
    clock.advance(1);
    expect(throttle.waitMs()).toBe(0);
    expect(throttle.countIn(MINUTE_MS)).toBe(0);
    expect(start).toBeLessThan(clock.now());
  });

  it('allows 400 in an hour: at 120 a minute the fourth minute is held until the hour window frees a slot', () => {
    const clock = clockAt();
    const throttle = new GraphThrottle({ now: clock.now, minGapMs: 0, jitterMs: 0 });
    const times: number[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const wait = throttle.waitMs();
      clock.advance(wait);
      times.push(clock.now());
      throttle.record(clock.now());
    }
    const busiest = (windowMs: number): number => { let best = 0; for (let i = 0; i < times.length; i += 1) { let n = 0; for (let j = i; j >= 0 && times[i]! - times[j]! < windowMs; j -= 1) n += 1; best = Math.max(best, n); } return best; };
    expect(busiest(MINUTE_MS)).toBeLessThanOrEqual(120);
    expect(busiest(HOUR_MS)).toBeLessThanOrEqual(400);
    // 400 an hour is the binding limit: the 400 after the first 400 need at least an hour and a half more.
    expect(times.at(-1)! - times[0]!).toBeGreaterThanOrEqual(1.5 * HOUR_MS);
  });

  it('keeps a minimum gap between two requests and only ever adds jitter (never makes the wait shorter than the limits allow)', () => {
    const clock = clockAt();
    const throttle = new GraphThrottle({ now: clock.now, minGapMs: 250, jitterMs: 100, random: () => 0.5 });
    throttle.record(clock.now());
    expect(throttle.waitMs()).toBe(250 + 50);
    clock.advance(250);
    expect(throttle.waitMs()).toBe(0);
    const worst = new GraphThrottle({ now: clock.now, minGapMs: 250, jitterMs: 100, random: () => 0 });
    worst.record(clock.now());
    expect(worst.waitMs()).toBe(250);
  });

  it('reloads from a persisted ledger (a restart cannot burst) and forgets what is older than an hour', () => {
    const clock = clockAt(10 * HOUR_MS);
    const ledger = Array.from({ length: 120 }, (_, i) => clock.now() - 10_000 + i);
    const throttle = new GraphThrottle({ now: clock.now, minGapMs: 0, jitterMs: 0 }, ledger);
    expect(throttle.waitMs()).toBe(ledger[0]! + MINUTE_MS - clock.now());
    const old = new GraphThrottle({ now: clock.now, minGapMs: 0, jitterMs: 0 }, Array.from({ length: 500 }, () => clock.now() - HOUR_MS - 1));
    expect(old.waitMs()).toBe(0);
    expect(old.countIn(HOUR_MS)).toBe(0);
  });
});

describe('the backoff and the estimate', () => {
  it('doubles from 30 seconds to a 30 minute cap with equal jitter (never below half of the step)', () => {
    expect([0, 1, 2, 3].map((s) => backoffDelayMs(s, () => 0))).toEqual([15_000, 30_000, 60_000, 120_000]);
    expect([0, 1, 2, 3].map((s) => backoffDelayMs(s, () => 1))).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(backoffDelayMs(50, () => 1)).toBe(BACKOFF_CAP_MS);
    expect(backoffDelayMs(50, () => 0)).toBe(BACKOFF_CAP_MS / 2);
    expect(backoffDelayMs(-3, () => 0)).toBe(15_000);
  });

  it('estimates a page and two resources each, in minutes at 120 a minute, and in hours past 400 requests', () => {
    expect(estimateFetch(0)).toEqual({ requests: 0, minutes: 0 });
    expect(estimateFetch(40)).toEqual({ requests: 120, minutes: 1 });
    expect(estimateFetch(100)).toEqual({ requests: 300, minutes: 3 });
    expect(estimateFetch(3000)).toEqual({ requests: 9000, minutes: 1350 });
  });
});

describe('the paced fetch', () => {
  it('sleeps through a short wait, records every request, and yields when the wait is too long', async () => {
    const clock = clockAt();
    const recorded: number[] = [];
    const sleeps: number[] = [];
    const throttle = new GraphThrottle({ now: clock.now, minGapMs: 250, jitterMs: 0 });
    const pacer = createPacer({ throttle, now: clock.now, sleep: (ms) => { sleeps.push(ms); clock.advance(ms); return Promise.resolve(); }, maxInlineWaitMs: 1_000, persist: (at) => recorded.push(at) });
    const base = (): Promise<Response> => Promise.resolve(new Response('ok'));
    const paced = pacer.fetch(base);
    await paced('https://graph.microsoft.com/v1.0/me');
    await paced('https://graph.microsoft.com/v1.0/me');
    expect(sleeps).toEqual([250]);
    expect(recorded).toHaveLength(2);
    expect(pacer.sent()).toBe(2);
    expect(pacer.yielded()).toBeNull();
    for (let i = 0; i < 130; i += 1) { throttle.record(clock.now()); }
    await expect(paced('https://graph.microsoft.com/v1.0/me')).rejects.toBeInstanceOf(ThrottleYield);
    expect(pacer.yielded()).toBeGreaterThan(1_000);
    expect(pacer.sent()).toBe(2);
  });
});
