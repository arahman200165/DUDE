import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { INK_RECOGNIZE_LIMITS, type InkRecognizeParams, type InkRecognizeResult } from '@dude-devtools/contracts/system/system-types';
import type { PlatformBridgePort } from '@dude-devtools/contracts/platform-ports';
import { RECOGNITION_LIMITS, type DecodedStrokeSet, type RecognitionStroke } from '@dude-devtools/savesphere';
import { PLATFORM_BRIDGE } from '../platform/platform-bridge.adapter';
import { FAKE_INK_WORDS, fakeElectronBridge, fakeInkSysCall, fakeSys } from '../platform/testing/fake-electron-bridge';
import { SAVESPHERE_INK_RECOGNIZER } from './savesphere-ink-recognizer.token';
import { WINDOWS_INK_ENGINE_ID, WindowsInkRecognizer, toRecognizeInkRequest } from './windows-ink-recognizer';

const stroke = (id: string, over: Partial<RecognitionStroke> = {}): RecognitionStroke => ({ id, x: [1, 2, 3], y: [1, 2, 3], t: [0, 8, 16], pressure: [0.4, 0.5, 0.6], startTime: 1_000, ...over });
const set = (...strokes: RecognitionStroke[]): DecodedStrokeSet => ({ strokes, width: 600, height: 300 });
const live = new AbortController().signal;

const recognizer = (call = fakeInkSysCall()): WindowsInkRecognizer => new WindowsInkRecognizer(() => fakeSys(call));

describe('WindowsInkRecognizer (Milestone 973 part B, PD-224)', () => {
  it('identifies itself as a device engine for the record', () => {
    const r = recognizer();
    expect(r.id).toBe(WINDOWS_INK_ENGINE_ID);
    expect(r.language).toBe('en');
    expect(r.source).toBe('device');
    expect(r.version.length).toBeGreaterThan(0);
  });

  it('is ready only when the helper reports a registered recognizer', async () => {
    expect(await recognizer(fakeInkSysCall({ available: true })).available()).toBe('ready');
    expect(await recognizer(fakeInkSysCall({ available: false })).available()).toBe('unavailable');
    expect(await new WindowsInkRecognizer(() => undefined).available()).toBe('unavailable');
    // A helper that fails, throws or answers nonsense is unavailable, never an exception.
    expect(await recognizer((async () => ({ ok: false, error: 'Windows system helper exited.' })) as never).available()).toBe('unavailable');
    expect(await recognizer((async () => { throw new Error('ipc'); }) as never).available()).toBe('unavailable');
    expect(await recognizer((async () => ({ ok: true, data: 'nope' })) as never).available()).toBe('unavailable');
  });

  it('probes with an empty stroke list and caches the answer for a while', async () => {
    const calls: InkRecognizeParams[] = [];
    let clock = 0;
    const call = (async (_method: string, params: InkRecognizeParams) => { calls.push(params); return { ok: true, data: { available: true, engine: 'windows-ink-recognizer', recognizer: 'x', language: 'en', lines: [] } }; }) as never;
    const r = new WindowsInkRecognizer(() => fakeSys(call), () => clock);
    await r.available();
    await r.available();
    expect(calls).toEqual([{ strokes: [] }]);
    clock += 6 * 60_000;
    await r.available();
    expect(calls).toHaveLength(2);
  });

  it('retries an unavailable engine sooner than a ready one and forgets a ready answer after a failed run', async () => {
    let answer = false;
    let clock = 0;
    const call = (async () => ({ ok: true, data: { available: answer, engine: 'windows-ink-recognizer', recognizer: '', language: 'en', lines: [] } })) as never;
    const r = new WindowsInkRecognizer(() => fakeSys(call), () => clock);
    expect(await r.available()).toBe('unavailable');
    answer = true;
    expect(await r.available()).toBe('unavailable');
    clock += 31_000;
    expect(await r.available()).toBe('ready');
    answer = false;
    await expect(r.recognize(set(stroke('a')), live)).rejects.toThrow(/unavailable/);
    expect(await r.available()).toBe('unavailable');
  });

  it('sends strokes as validated columns (rebased start times, no ids) and maps lines back to stroke ids', async () => {
    const seen: InkRecognizeParams[] = [];
    const inner = fakeInkSysCall();
    const call = (async (method: string, params: InkRecognizeParams) => { seen.push(params); return inner(method as never, params as never); }) as never;
    const r = new WindowsInkRecognizer(() => fakeSys(call));
    const out = await r.recognize(set(stroke('s1', { startTime: 5_000 }), stroke('s2', { startTime: 5_400 }), stroke('s3', { startTime: 6_000 })), live);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.strokes.map((s) => s.start)).toEqual([0, 400, 1000]);
    expect(Object.keys(seen[0]?.strokes[0] ?? {}).sort()).toEqual(['pressure', 'start', 't', 'x', 'y']);
    expect(out.lines).toEqual([
      { text: FAKE_INK_WORDS[0], strokeIds: ['s1'] },
      { text: FAKE_INK_WORDS[1], strokeIds: ['s2'] },
      { text: FAKE_INK_WORDS[2], strokeIds: ['s3'] },
    ]);
    expect(out.confidence).toBeUndefined();
  });

  it('sanitizes what the helper returns: control characters, unknown stroke ids, bounds', async () => {
    const reply: InkRecognizeResult = {
      available: true, engine: 'windows-ink-recognizer', recognizer: 'r', language: 'en',
      lines: [
        { text: '  hello\u0000\n  world  ', strokeIndexes: [0, 0, 7, -1, 1.5] },
        { text: '   ', strokeIndexes: [0] },
        { text: 'x'.repeat(RECOGNITION_LIMITS.maxLineChars + 50), strokeIndexes: [] },
      ],
    };
    const call = (async () => ({ ok: true, data: reply })) as never;
    const out = await new WindowsInkRecognizer(() => fakeSys(call)).recognize(set(stroke('a')), live);
    expect(out.lines).toHaveLength(2);
    expect(out.lines[0]).toEqual({ text: 'hello world', strokeIds: ['a'] });
    expect(out.lines[1]?.text).toHaveLength(RECOGNITION_LIMITS.maxLineChars);
  });

  it('fails the run (never returns made-up text) when the helper fails, is unavailable or answers garbage', async () => {
    await expect(recognizer((async () => ({ ok: false, error: 'Ink recognition engine unavailable.', code: 3221225477 })) as never).recognize(set(stroke('a')), live)).rejects.toThrow(/engine unavailable/);
    await expect(recognizer((async () => ({ ok: true, data: [] })) as never).recognize(set(stroke('a')), live)).rejects.toThrow(/unreadable/);
    await expect(recognizer(fakeInkSysCall({ available: false })).recognize(set(stroke('a')), live)).rejects.toThrow(/No English handwriting/);
    await expect(new WindowsInkRecognizer(() => undefined).recognize(set(stroke('a')), live)).rejects.toThrow(/not available/);
  });

  it('honours an abort before the call and while the helper works', async () => {
    const call = vi.fn(fakeInkSysCall());
    const r = new WindowsInkRecognizer(() => fakeSys(call as never));
    const early = new AbortController();
    early.abort();
    await expect(r.recognize(set(stroke('a')), early.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(call).not.toHaveBeenCalled();

    const during = new AbortController();
    const slow = (async () => { during.abort(); return { ok: true, data: { available: true, engine: 'windows-ink-recognizer', recognizer: 'r', language: 'en', lines: [{ text: 'late', strokeIndexes: [0] }] } }; }) as never;
    await expect(new WindowsInkRecognizer(() => fakeSys(slow)).recognize(set(stroke('a')), during.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('answers an all-unusable stroke set with no lines and no helper call', async () => {
    const call = vi.fn(fakeInkSysCall());
    const r = new WindowsInkRecognizer(() => fakeSys(call as never));
    expect(await r.recognize(set(stroke('a', { x: [Number.NaN], y: [1], t: [0], pressure: [1] })), live)).toEqual({ lines: [] });
    expect(call).not.toHaveBeenCalled();
  });
});

describe('toRecognizeInkRequest', () => {
  it('drops non-finite samples, clamps into the bounds main enforces and keeps stroke order', () => {
    const { strokes, ids } = toRecognizeInkRequest(set(
      stroke('a', { x: [1, Number.NaN, 3, 1e12], y: [1, 2, Number.POSITIVE_INFINITY, -1e12], t: [0, 1, 2, -5], pressure: [2, -1, Number.NaN, 0.5] }),
      stroke('b'),
    ));
    expect(ids).toEqual(['a', 'b']);
    expect(strokes[0]).toEqual({ start: 0, x: [1, 1e6], y: [1, -1e6], t: [0, 0], pressure: [1, 0.5] });
  });

  it('thins a set past the point limits and never exceeds the stroke, per-stroke or total bounds', () => {
    const big = (id: string, n: number): RecognitionStroke => stroke(id, { x: Array.from({ length: n }, (_, i) => i), y: new Array<number>(n).fill(1), t: Array.from({ length: n }, (_, i) => i), pressure: new Array<number>(n).fill(0.5) });
    const perStroke = toRecognizeInkRequest(set(big('a', INK_RECOGNIZE_LIMITS.maxPointsPerStroke * 2)));
    expect(perStroke.strokes[0]?.x).toHaveLength(INK_RECOGNIZE_LIMITS.maxPointsPerStroke);
    expect(perStroke.strokes[0]?.x[0]).toBe(0);
    expect(perStroke.strokes[0]?.x.at(-1)).toBe(INK_RECOGNIZE_LIMITS.maxPointsPerStroke * 2 - 1);
    const many = Array.from({ length: 30 }, (_, i) => big(`s${i}`, 10_000));
    const total = toRecognizeInkRequest(set(...many)).strokes.reduce((sum, s) => sum + s.x.length, 0);
    expect(total).toBeLessThanOrEqual(INK_RECOGNIZE_LIMITS.maxTotalPoints);
    expect(total).toBeGreaterThan(INK_RECOGNIZE_LIMITS.maxTotalPoints / 2);
    const tooMany = toRecognizeInkRequest(set(...Array.from({ length: INK_RECOGNIZE_LIMITS.maxStrokes + 10 }, (_, i) => stroke(`s${i}`))));
    expect(tooMany.strokes).toHaveLength(INK_RECOGNIZE_LIMITS.maxStrokes);
  });
});

describe('SAVESPHERE_INK_RECOGNIZER on each host', () => {
  const withBridge = (port: PlatformBridgePort): InstanceType<typeof WindowsInkRecognizer> | null => {
    TestBed.configureTestingModule({ providers: [{ provide: PLATFORM_BRIDGE, useValue: port }] });
    return TestBed.inject(SAVESPHERE_INK_RECOGNIZER) as WindowsInkRecognizer | null;
  };

  it('is null on the web and the PWA (no desktop bridge)', () => {
    expect(withBridge({ get: () => undefined })).toBeNull();
  });

  it('is a ready Windows recognizer on desktop when the helper has a recognizer, and unavailable when it has none', async () => {
    const ready = withBridge({ get: () => fakeElectronBridge({ sys: fakeSys(fakeInkSysCall()) }) });
    expect(ready).toBeInstanceOf(WindowsInkRecognizer);
    expect(await ready?.available()).toBe('ready');
    TestBed.resetTestingModule();
    const none = withBridge({ get: () => fakeElectronBridge() });
    expect(none).toBeInstanceOf(WindowsInkRecognizer);
    expect(await none?.available()).toBe('unavailable');
  });

  it('is null when the bridge is not a desktop bridge', () => {
    expect(withBridge({ get: () => fakeElectronBridge({ platform: { isDesktop: false, wasRestoredAfterCrash: false } as never }) })).toBeNull();
  });
});
