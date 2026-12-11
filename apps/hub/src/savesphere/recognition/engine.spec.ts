import { describe, expect, it } from 'vitest';
import type { InkRecognizerAvailability } from '@dude-devtools/savesphere';
import { createInkEngineRegistry } from './engine.js';
import { fakeEngine } from './recognition-fixture.js';

describe('the Hub ink engine registry (Milestone 973 seam)', () => {
  it('has no engine by default: nothing is selected and the fingerprint is empty', async () => {
    const registry = createInkEngineRegistry();
    expect(registry.list()).toEqual([]);
    expect(await registry.select()).toBeUndefined();
    expect(await registry.fingerprint()).toBe('');
  });

  it('prefers the Windows ink recognizer over Tesseract whatever the registration order', async () => {
    const tesseract = fakeEngine({ id: 'tesseract', kind: 'tesseract', version: '7.0.0' });
    const windows = fakeEngine({ id: 'windows-ink-recognizer', kind: 'windows-ink', version: '10.0' });
    expect((await createInkEngineRegistry([tesseract, windows]).select())?.engine.id).toBe('windows-ink-recognizer');
    expect((await createInkEngineRegistry([windows, tesseract]).select())?.engine.id).toBe('windows-ink-recognizer');
  });

  it('falls back to Tesseract when the Windows recognizer is not ready, or when its availability check throws', async () => {
    const tesseract = fakeEngine({ id: 'tesseract', kind: 'tesseract' });
    const unavailable = fakeEngine({ id: 'windows-ink-recognizer', kind: 'windows-ink', availability: 'unavailable' });
    const throwing = fakeEngine({ id: 'windows-ink-recognizer', kind: 'windows-ink', available: async () => { throw new Error('helper missing'); } });
    expect((await createInkEngineRegistry([unavailable, tesseract]).select())?.engine.id).toBe('tesseract');
    expect((await createInkEngineRegistry([throwing, tesseract]).select())?.engine.id).toBe('tesseract');
    expect(await createInkEngineRegistry([unavailable]).select()).toBeUndefined();
  });

  it('fingerprints exactly the available engines, so it changes when the usable set changes', async () => {
    let ready: InkRecognizerAvailability = 'ready';
    const registry = createInkEngineRegistry([fakeEngine({ id: 'tesseract', version: '7.0.0' }), fakeEngine({ id: 'windows-ink-recognizer', kind: 'windows-ink', version: '10', available: async () => ready })]);
    expect(await registry.fingerprint()).toBe('tesseract@7.0.0,windows-ink-recognizer@10');
    ready = 'unavailable';
    expect(await registry.fingerprint()).toBe('tesseract@7.0.0');
    registry.register(fakeEngine({ id: 'tesseract', version: '7.1.0' }));
    expect(await registry.fingerprint()).toBe('tesseract@7.1.0');
    expect(registry.unregister('tesseract')).toBe(true);
    expect(registry.unregister('tesseract')).toBe(false);
    expect(await registry.fingerprint()).toBe('');
  });

  it('keeps the provenance the record needs: a stable id, a version and the Hub as the source', async () => {
    const picked = await createInkEngineRegistry([fakeEngine({ id: 'tesseract', version: '7.0.0' })]).select();
    expect(picked).toMatchObject({ identity: 'tesseract@7.0.0', engine: { id: 'tesseract', version: '7.0.0', language: 'en', source: 'hub' } });
  });
});
