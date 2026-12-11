import { describe, expect, it, vi } from 'vitest';
import { answerOf, consentStoreOver, createHandwritingService, statusOf, type HandwritingConsentStore, type HandwritingNative } from './handwriting';

const REQUEST = { strokes: [{ id: 's1', x: [1], y: [2], t: [0], startTime: 0 }], width: 100, height: 50 };

function fakeNative(overrides: Partial<HandwritingNative> = {}) {
  const calls: string[] = [];
  const native: HandwritingNative = {
    setConsent: vi.fn(async (word: string) => { calls.push(`setConsent:${word}`); }),
    recognizerStatus: vi.fn(async () => { calls.push('status'); return { state: 'ready', modelBytes: null, reason: null }; }),
    downloadModel: vi.fn(async () => { calls.push('download'); return { state: 'ready' }; }),
    recognize: vi.fn(async () => { calls.push('recognize'); return { lines: [{ text: 'hello' }], confidence: null }; }),
    ...overrides,
  };
  return { native, calls };
}
function fakeStore(initial: unknown = undefined) {
  let value = initial;
  const writes: unknown[] = [];
  const store: HandwritingConsentStore = { read: async () => value, write: async consent => { writes.push(consent); value = consent; } };
  return { store, writes, get value() { return value; } };
}

describe('consent state machine', () => {
  it('unset: the first status request shows the prompt, answers needs-consent and touches nothing native but setConsent(unset)', async () => {
    const { native, calls } = fakeNative();
    const s = fakeStore();
    const service = createHandwritingService({ native, store: s.store });
    const prompts: boolean[] = [];
    service.subscribePrompt(() => prompts.push(service.promptVisible()));
    expect(service.promptVisible()).toBe(false);
    expect(await service.status()).toEqual({ state: 'needs-consent' });
    expect(service.promptVisible()).toBe(true);
    expect(prompts).toEqual([true]);
    expect(await service.recognize(REQUEST)).toEqual({ error: 'needs-consent' });
    expect(calls).toEqual(['setConsent:unset']);
    expect(s.writes).toEqual([]);
  });

  it('accept: persists accepted, tells native, then downloads, then pushes the new status (the editor rescans on it)', async () => {
    const { native, calls } = fakeNative();
    const s = fakeStore();
    const service = createHandwritingService({ native, store: s.store });
    const pushed: unknown[] = [];
    service.subscribe(status => pushed.push(status));
    await service.status();
    await service.accept();
    expect(s.writes).toEqual(['accepted']);
    expect(calls).toEqual(['setConsent:unset', 'setConsent:accepted', 'download']);
    expect(service.promptVisible()).toBe(false);
    expect(service.consent()).toBe('accepted');
    expect(pushed).toEqual([{ state: 'ready' }]);
    expect(await service.status()).toEqual({ state: 'ready' });
    expect(await service.recognize(REQUEST)).toEqual({ lines: [{ text: 'hello' }] });
    expect(native.recognize).toHaveBeenCalledWith(JSON.stringify(REQUEST));
  });

  it('accept with a failed download pushes unavailable, and a second tap while one is running starts no second download', async () => {
    let release!: () => void;
    const { native } = fakeNative({ downloadModel: vi.fn(() => new Promise(resolve => { release = () => resolve({ state: 'unavailable' }); })) });
    const service = createHandwritingService({ native, store: fakeStore().store });
    const pushed: unknown[] = [];
    service.subscribe(status => pushed.push(status));
    const first = service.accept();
    const second = service.accept();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await Promise.all([first, second]);
    expect(native.downloadModel).toHaveBeenCalledTimes(1);
    expect(pushed).toEqual([{ state: 'unavailable' }]);
  });

  it('accept persists before anything is asked of Google: a store that cannot write stops everything and keeps the prompt', async () => {
    const { native, calls } = fakeNative();
    const store: HandwritingConsentStore = { read: async () => undefined, write: async () => { throw new Error('disk full'); } };
    const service = createHandwritingService({ native, store });
    await service.status();
    await expect(service.accept()).rejects.toThrow('disk full');
    expect(calls).toEqual(['setConsent:unset']);
    expect(service.promptVisible()).toBe(true);
    expect(service.consent()).toBe('unset');
  });

  it('decline: persists declined, tells native, never downloads, and reads as unavailable from then on', async () => {
    const { native, calls } = fakeNative();
    const s = fakeStore();
    const service = createHandwritingService({ native, store: s.store });
    await service.status();
    await service.decline();
    expect(s.writes).toEqual(['declined']);
    expect(calls).toEqual(['setConsent:unset', 'setConsent:declined']);
    expect(service.promptVisible()).toBe(false);
    expect(await service.status()).toEqual({ state: 'unavailable' });
    expect(await service.recognize(REQUEST)).toEqual({ error: 'declined' });
    expect(native.downloadModel).not.toHaveBeenCalled();
    expect(native.recognizerStatus).not.toHaveBeenCalled();
    expect(native.recognize).not.toHaveBeenCalled();
  });

  it('a restart keeps the decision: declined never prompts or downloads, accepted goes straight to native, unset asks again', async () => {
    const declined = fakeNative();
    const a = createHandwritingService({ native: declined.native, store: fakeStore('declined').store });
    expect(await a.status()).toEqual({ state: 'unavailable' });
    expect(a.promptVisible()).toBe(false);
    expect(declined.calls).toEqual(['setConsent:declined']);

    const accepted = fakeNative();
    const b = createHandwritingService({ native: accepted.native, store: fakeStore('accepted').store });
    expect(await b.status()).toEqual({ state: 'ready' });
    expect(b.promptVisible()).toBe(false);
    expect(accepted.calls).toEqual(['setConsent:accepted', 'status']);
    expect(accepted.native.downloadModel).not.toHaveBeenCalled();

    const unset = fakeNative();
    const c = createHandwritingService({ native: unset.native, store: fakeStore('maybe').store });
    expect(await c.status()).toEqual({ state: 'needs-consent' });
    expect(c.promptVisible()).toBe(true);
  });

  it('a note screen that goes away with the prompt open hides it without deciding', async () => {
    const service = createHandwritingService({ native: fakeNative().native, store: fakeStore().store });
    await service.status();
    service.dismissPrompt();
    expect(service.promptVisible()).toBe(false);
    expect(service.consent()).toBe('unset');
    await service.status();
    expect(service.promptVisible()).toBe(true);
  });

  it('without the native module nothing is prompted and everything is unavailable', async () => {
    const service = createHandwritingService({ native: null, store: fakeStore().store });
    expect(await service.status()).toEqual({ state: 'unavailable' });
    expect(service.promptVisible()).toBe(false);
    expect(await service.recognize(REQUEST)).toEqual({ error: 'unavailable' });
  });

  it('a native module that throws is unavailable or failed, never an exception', async () => {
    const { native } = fakeNative({ recognizerStatus: vi.fn(async () => { throw new Error('x'); }), recognize: vi.fn(async () => { throw new Error('strokes in message'); }) });
    const service = createHandwritingService({ native, store: fakeStore('accepted').store });
    expect(await service.status()).toEqual({ state: 'unavailable' });
    expect(await service.recognize(REQUEST)).toEqual({ error: 'failed' });
  });
});

describe('native answers are never trusted', () => {
  it('statusOf accepts only the four availability words and a whole non-negative size', () => {
    expect(statusOf({ state: 'downloading', modelBytes: 20_000_000, reason: null })).toEqual({ state: 'downloading', modelBytes: 20_000_000 });
    expect(statusOf({ state: 'ready', modelBytes: -1 })).toEqual({ state: 'ready' });
    expect(statusOf({ state: 'sure' })).toEqual({ state: 'unavailable' });
    expect(statusOf(null)).toEqual({ state: 'unavailable' });
  });

  it('answerOf keeps plain text lines and closed error words only', () => {
    expect(answerOf({ lines: [{ text: 'a' }, { text: 'b' }], confidence: null })).toEqual({ lines: [{ text: 'a' }, { text: 'b' }] });
    expect(answerOf({ error: 'busy' })).toEqual({ error: 'busy' });
    expect(answerOf({ error: 'kaboom at line 3' })).toEqual({ error: 'failed' });
    expect(answerOf({ lines: [{ text: 1 }] })).toEqual({ error: 'failed' });
    expect(answerOf({ lines: 'x' })).toEqual({ error: 'failed' });
    expect(answerOf(undefined)).toEqual({ error: 'failed' });
  });
});

describe('consentStoreOver', () => {
  it('reads and writes the device setting savesphere.ink:handwritingModelConsent', async () => {
    const port = { get: vi.fn(async () => 'accepted'), set: vi.fn(async () => undefined) };
    const store = consentStoreOver(port);
    expect(await store.read()).toBe('accepted');
    await store.write('declined');
    expect(port.get).toHaveBeenCalledWith('savesphere.ink', 'handwritingModelConsent');
    expect(port.set).toHaveBeenCalledWith('savesphere.ink', 'handwritingModelConsent', 'declined');
  });
});
