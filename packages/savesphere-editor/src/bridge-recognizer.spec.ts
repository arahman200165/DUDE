import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecodedStrokeSet } from '@dude-devtools/savesphere';
import { parseToNative, type ToNativeMessage } from './bridge.js';
import { createBridgeInkRecognizer, recognizeRequestOf, type BridgeInkRecognizer } from './bridge-recognizer.js';

const strokes = (): DecodedStrokeSet => ({
  width: 600,
  height: 240,
  strokes: [{ id: 's1', x: [1.00049, 2, 3], y: [4, 5, 6], t: [0, 7.4, 6], pressure: [0.5, 0.5, 0.5], startTime: 120.6 }],
});

let frames: ToNativeMessage[];
let recognizer: BridgeInkRecognizer;
beforeEach(() => {
  vi.useFakeTimers();
  frames = [];
  recognizer = createBridgeInkRecognizer({
    post: frame => {
      const parsed = parseToNative(frame);
      if (!parsed.ok) throw new Error(`the adapter posted a frame the bridge refuses: ${parsed.detail}`);
      frames.push(parsed.message);
    },
  });
});
afterEach(() => { vi.useRealTimers(); });

describe('recognizeRequestOf', () => {
  it('rounds positions to 1/1000, keeps times whole and never decreasing, and drops pressure', () => {
    const request = recognizeRequestOf('r1', 'ink', strokes());
    expect(request.strokes).toEqual([{ id: 's1', x: [1, 2, 3], y: [4, 5, 6], t: [0, 7, 7], startTime: 121 }]);
    expect(request.width).toBe(600);
  });
});

describe('available()', () => {
  it('asks native and resolves from the recognizer-status that answers', async () => {
    const answer = recognizer.available();
    expect(frames).toEqual([{ type: 'recognizer-status-request' }]);
    recognizer.receive({ type: 'recognizer-status', state: 'ready' });
    await expect(answer).resolves.toBe('ready');
  });

  it('shares one request between concurrent callers', async () => {
    const a = recognizer.available();
    const b = recognizer.available();
    expect(frames).toHaveLength(1);
    recognizer.receive({ type: 'recognizer-status', state: 'needs-consent' });
    expect(await a).toBe('needs-consent');
    expect(await b).toBe('needs-consent');
  });

  it('is unavailable when native never answers', async () => {
    const answer = recognizer.available();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(answer).resolves.toBe('unavailable');
  });

  it('reports a changed state, including an unasked push, once', () => {
    const seen: string[] = [];
    recognizer.onStatusChange(state => seen.push(state));
    recognizer.receive({ type: 'recognizer-status', state: 'needs-consent' });
    recognizer.receive({ type: 'recognizer-status', state: 'needs-consent' });
    recognizer.receive({ type: 'recognizer-status', state: 'downloading' });
    recognizer.receive({ type: 'recognizer-status', state: 'ready', modelBytes: 20_000_000 });
    expect(seen).toEqual(['needs-consent', 'downloading', 'ready']);
  });
});

describe('recognize()', () => {
  it('sends one strictly valid recognize-request and resolves the lines of the matching result', async () => {
    const result = recognizer.recognize(strokes(), new AbortController().signal);
    expect(frames).toHaveLength(1);
    const request = frames[0]!;
    if (request.type !== 'recognize-request') throw new Error('expected a recognize-request');
    expect(request.strokes[0]).toEqual({ id: 's1', x: [1, 2, 3], y: [4, 5, 6], t: [0, 7, 7], startTime: 121 });
    recognizer.receive({ type: 'recognize-result', requestId: 'someone-else', lines: [{ text: 'wrong' }] });
    recognizer.receive({ type: 'recognize-result', requestId: request.requestId, lines: [{ text: 'hello world' }] });
    await expect(result).resolves.toEqual({ lines: [{ text: 'hello world' }] });
  });

  it('rejects with the closed error word native sent', async () => {
    const result = recognizer.recognize(strokes(), new AbortController().signal);
    const request = frames[0] as Extract<ToNativeMessage, { type: 'recognize-request' }>;
    recognizer.receive({ type: 'recognize-result', requestId: request.requestId, error: 'needs-consent' });
    await expect(result).rejects.toMatchObject({ code: 'needs-consent' });
  });

  it('rejects an answer that has neither lines nor a known error as failed', async () => {
    const result = recognizer.recognize(strokes(), new AbortController().signal);
    const request = frames[0] as Extract<ToNativeMessage, { type: 'recognize-request' }>;
    recognizer.receive({ type: 'recognize-result', requestId: request.requestId });
    await expect(result).rejects.toMatchObject({ code: 'failed' });
  });

  it('times out when native does not answer, and ignores a late answer', async () => {
    const result = recognizer.recognize(strokes(), new AbortController().signal);
    const request = frames[0] as Extract<ToNativeMessage, { type: 'recognize-request' }>;
    const assertion = expect(result).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(90_000);
    await assertion;
    expect(() => recognizer.receive({ type: 'recognize-result', requestId: request.requestId, lines: [] })).not.toThrow();
  });

  it('rejects as aborted when the signal fires, and posts nothing for an already aborted signal', async () => {
    const controller = new AbortController();
    const result = recognizer.recognize(strokes(), controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    const aborted = new AbortController();
    aborted.abort();
    await expect(recognizer.recognize(strokes(), aborted.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(frames).toHaveLength(1);
  });

  it('refuses a stroke set that does not fit one frame (the Hub reads it instead) and posts nothing', async () => {
    const big: DecodedStrokeSet = { width: 10, height: 10, strokes: [{ id: 's', x: [0], y: [0], t: [0], pressure: [1], startTime: 0 }, ...Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, x: Array(12_000).fill(1), y: Array(12_000).fill(1), t: Array(12_000).fill(0), pressure: Array(12_000).fill(1), startTime: 0 }))] };
    await expect(recognizer.recognize(big, new AbortController().signal)).rejects.toMatchObject({ code: 'too-large' });
    expect(frames).toHaveLength(0);
  });

  it('rejects what waits when disposed', async () => {
    const result = recognizer.recognize(strokes(), new AbortController().signal);
    recognizer.dispose();
    await expect(result).rejects.toMatchObject({ code: 'unavailable' });
    await expect(recognizer.available()).resolves.toBe('unavailable');
  });
});
