// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import {
  INK_RECOGNITION_ORIGIN,
  META_FIELD,
  SCHEMA_VERSION_META_KEY,
  contentFragment,
  createNoteDoc,
  inkMapName,
  isRecordStale,
  readRecord,
  recognitionMapName,
  writeRecord,
} from '@dude-devtools/savesphere-doc';
import { InkStore, type PlacedStroke } from '@dude-devtools/savesphere-ink';
import type { DecodedStrokeSet, InkRecognizer, InkRecognizerAvailability, RecognizedInk } from '@dude-devtools/savesphere';
import { InkRecognitionScheduler, INK_RECOGNITION_IDLE_MS, type InkRecognitionEvent } from './ink-recognition.js';
import { createSaveSphereExtensions } from './extensions.js';

const SHA = 'c'.repeat(64);

function stroke(id: string, y = 10): PlacedStroke {
  const points = Array.from({ length: 10 }, (_, i) => ({ x: 10 + i * 6, y: y + Math.sin(i / 2) * 8, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 }));
  return { id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1000, points };
}

function nodes(...ids: string[]): Y.XmlElement[] {
  return ids.map((id) => {
    const el = new Y.XmlElement('inkBlock');
    el.setAttribute('blockId', id);
    el.setAttribute('height', '240' as never);
    el.setAttribute('paper', 'none');
    return el;
  });
}

interface FakeRecognizer extends InkRecognizer {
  calls: Array<{ set: DecodedStrokeSet; signal: AbortSignal }>;
  availability: InkRecognizerAvailability;
  reply: (set: DecodedStrokeSet, signal: AbortSignal) => Promise<RecognizedInk>;
  active: number;
  maxActive: number;
}

function fake(text = 'hello'): FakeRecognizer {
  const r: FakeRecognizer = {
    id: 'fake-engine',
    version: '9.9',
    language: 'en',
    calls: [],
    availability: 'ready',
    active: 0,
    maxActive: 0,
    reply: async (set) => ({ lines: [{ text: `${text} ${set.strokes.length}`, strokeIds: set.strokes.map((s) => s.id) }], confidence: 0.75 }),
    available: async () => r.availability,
    async recognize(set, signal) {
      r.calls.push({ set, signal });
      r.active++;
      r.maxActive = Math.max(r.maxActive, r.active);
      try {
        return await r.reply(set, signal);
      } finally {
        r.active--;
      }
    },
  };
  return r;
}

function rig(options: { containers?: string[]; editable?: () => boolean; observeRemote?: boolean; recognizer?: FakeRecognizer } = {}) {
  const doc = createNoteDoc();
  const ids = options.containers ?? ['ink1'];
  contentFragment(doc).insert(0, nodes(...ids));
  const stores = new Map(ids.map((id) => [id, new InkStore(doc, { container: inkMapName(id), origin: 'ink' })]));
  const recognizer = options.recognizer ?? fake();
  const events: InkRecognitionEvent[] = [];
  const scheduler = new InkRecognitionScheduler({
    doc,
    recognizer,
    isEditable: options.editable ?? (() => true),
    observeRemote: options.observeRemote,
    now: () => 1_800_000_000_000,
    onEvent: (e) => events.push(e),
  });
  return { doc, stores, recognizer, scheduler, events, store: stores.get(ids[0]!)! };
}

/** Let promise continuations run (recognition is async) without moving the fake clock. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const advance = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('InkRecognitionScheduler timing', () => {
  it('recognizes a container 2 s after its last stroke and writes a fresh record with the engine metadata', async () => {
    const { doc, store, recognizer, scheduler } = rig();
    scheduler.start();
    store.add(stroke('s1'));
    await advance(INK_RECOGNITION_IDLE_MS - 1);
    expect(recognizer.calls).toHaveLength(0);
    await advance(1);
    expect(recognizer.calls).toHaveLength(1);
    expect(recognizer.calls[0]!.set.strokes.map((s) => s.id)).toEqual(['s1']);
    expect(recognizer.calls[0]!.set.width).toBeGreaterThan(0);
    expect(readRecord(doc, 'ink1')).toEqual({
      lines: [{ text: 'hello 1', strokeIds: ['s1'] }],
      engine: 'fake-engine',
      engineVersion: '9.9',
      language: 'en',
      strokeHash: expect.stringMatching(/^[0-9a-f]{16}$/),
      recognizedAt: 1_800_000_000_000,
      confidence: 0.75,
      source: 'device',
    });
    expect(isRecordStale(doc, 'ink1')).toBe(false);
    expect(scheduler.idle).toBe(true);
    scheduler.dispose();
  });

  it('every stroke, erase and transform restarts the idle time, so one run covers the final set', async () => {
    const { doc, store, recognizer, scheduler } = rig();
    scheduler.start();
    store.add(stroke('s1'));
    await advance(1500);
    store.add(stroke('s2', 50));
    await advance(1500);
    store.transform(['s1'], [1, 0, 0, 1, 5, 0]);
    await advance(1500);
    store.erase(['s2']);
    await advance(1999);
    expect(recognizer.calls).toHaveLength(0);
    await advance(1);
    expect(recognizer.calls).toHaveLength(1);
    expect(recognizer.calls[0]!.set.strokes.map((s) => s.id)).toEqual(['s1']);
    expect(isRecordStale(doc, 'ink1')).toBe(false);
    scheduler.dispose();
  });

  it('arms stale containers when it starts (ink that was never recognized) and leaves fresh ones alone', async () => {
    const { doc, store, recognizer, scheduler } = rig({ containers: ['a', 'b'] });
    store.add(stroke('s1'));
    new InkStore(doc, { container: inkMapName('b') }).add(stroke('b1'));
    const input = { lines: [{ text: 'old', strokeIds: [] }], engine: 'x', engineVersion: '1', language: 'en', recognizedAt: 1, source: 'device' as const };
    const hashB = (await import('@dude-devtools/savesphere-doc')).currentStrokeHash(doc, 'b');
    writeRecord(doc, 'b', { ...input, strokeHash: hashB });
    scheduler.start();
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(recognizer.calls.map((c) => c.set.strokes[0]!.id)).toEqual(['s1']);
    scheduler.dispose();
  });

  it('recognizes containers one at a time', async () => {
    const { store, stores, recognizer, scheduler } = rig({ containers: ['a', 'b', 'c'] });
    recognizer.reply = async (set) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { lines: [{ text: `t${set.strokes.length}` }] };
    };
    scheduler.start();
    store.add(stroke('a1'));
    stores.get('b')!.add(stroke('b1'));
    stores.get('c')!.add(stroke('c1'));
    await advance(INK_RECOGNITION_IDLE_MS);
    await advance(400);
    expect(recognizer.calls).toHaveLength(3);
    expect(recognizer.maxActive).toBe(1);
    scheduler.dispose();
  });
});

describe('InkRecognitionScheduler cancellation and races', () => {
  it('aborts the run in flight when a new stroke arrives and ignores its late result', async () => {
    const { doc, store, recognizer, scheduler } = rig();
    let release: ((value: RecognizedInk) => void) | undefined;
    recognizer.reply = (set, signal) =>
      new Promise((resolve) => {
        if (set.strokes.length === 1) release = resolve;
        else resolve({ lines: [{ text: 'second', strokeIds: [] }] });
        signal.addEventListener('abort', () => undefined);
      });
    scheduler.start();
    store.add(stroke('s1'));
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(recognizer.calls).toHaveLength(1);
    store.add(stroke('s2', 60));
    expect(recognizer.calls[0]!.signal.aborted).toBe(true);
    release!({ lines: [{ text: 'first (late)', strokeIds: [] }] });
    await flush();
    expect(readRecord(doc, 'ink1')).toBeUndefined();
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(recognizer.calls).toHaveLength(2);
    expect(readRecord(doc, 'ink1')?.lines[0]?.text).toBe('second');
    scheduler.dispose();
  });

  it('re-arms when the strokes changed without the scheduler seeing it (write refused with stale-input)', async () => {
    const { doc, store, recognizer, scheduler, events } = rig();
    let first = true;
    recognizer.reply = async () => {
      if (first) {
        first = false;
        // a remote replica's stroke arrives while the engine runs: remote transactions are not triggers by default
        const remote = new Y.Doc();
        Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
        new InkStore(remote, { container: inkMapName('ink1') }).add(stroke('r1', 90));
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(doc)), 'remote');
      }
      return { lines: [{ text: 'text', strokeIds: [] }] };
    };
    scheduler.start();
    store.add(stroke('s1'));
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(events.map((e) => e.type)).toContain('stale-input');
    expect(readRecord(doc, 'ink1')).toBeUndefined();
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(recognizer.calls).toHaveLength(2);
    expect(isRecordStale(doc, 'ink1')).toBe(false);
    scheduler.dispose();
  });

  it('ignores remote changes unless asked to observe them', async () => {
    for (const observeRemote of [false, true]) {
      const { doc, recognizer, scheduler } = rig({ observeRemote });
      scheduler.start();
      const remote = new Y.Doc();
      Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
      new InkStore(remote, { container: inkMapName('ink1') }).add(stroke('r1'));
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(doc)), 'remote');
      await advance(INK_RECOGNITION_IDLE_MS * 2);
      // not observed: the start-time scan found nothing to do (no strokes then) and the remote stroke armed nothing
      expect(recognizer.calls.length).toBe(observeRemote ? 1 : 0);
      scheduler.dispose();
    }
  });

  it('clears the record when every stroke was erased', async () => {
    const { doc, store, scheduler, events } = rig();
    scheduler.start();
    store.add(stroke('s1'));
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(readRecord(doc, 'ink1')).toBeDefined();
    store.erase(['s1']);
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(readRecord(doc, 'ink1')).toBeUndefined();
    expect(doc.getMap(recognitionMapName('ink1')).size).toBe(0);
    expect(events.map((e) => e.type)).toContain('cleared');
    scheduler.dispose();
  });
});

describe('InkRecognitionScheduler: undo, read-only, compatibility, availability, failures', () => {
  it('recognition creates no undo step and writes with the recognition origin', async () => {
    const { doc, store, scheduler } = rig();
    const undo = new Y.UndoManager([contentFragment(doc), doc.getMap(inkMapName('ink1')), doc.getMap(recognitionMapName('ink1'))], { trackedOrigins: new Set([null, 'ink']) });
    const origins: unknown[] = [];
    doc.on('afterTransaction', (tr: Y.Transaction) => origins.push(tr.origin));
    scheduler.start();
    store.add(stroke('s1'));
    expect(undo.undoStack).toHaveLength(1);
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(readRecord(doc, 'ink1')).toBeDefined();
    expect(undo.undoStack).toHaveLength(1);
    expect(origins[origins.length - 1]).toBe(INK_RECOGNITION_ORIGIN);
    undo.undo(); // undoing the stroke removes only the stroke; the recognized text is stale, and gets cleared by the next run
    expect(doc.getMap(inkMapName('ink1')).size).toBe(0);
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(readRecord(doc, 'ink1')).toBeUndefined();
    scheduler.dispose();
  });

  it('does nothing on a read-only editor, and recognizes after rescan once it is editable', async () => {
    let editable = false;
    const { doc, store, recognizer, scheduler, events } = rig({ editable: () => editable });
    scheduler.start();
    store.add(stroke('s1'));
    await advance(INK_RECOGNITION_IDLE_MS * 2);
    expect(recognizer.calls).toHaveLength(0);
    expect(readRecord(doc, 'ink1')).toBeUndefined();
    expect(events).toContainEqual({ type: 'skipped', blockId: 'ink1', reason: 'read-only' });
    editable = true;
    scheduler.rescan();
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(recognizer.calls).toHaveLength(1);
    scheduler.dispose();
  });

  it('never runs on a document that needs a newer editor (update-required)', async () => {
    const { doc, store, recognizer, scheduler, events } = rig();
    doc.getMap(META_FIELD).set(SCHEMA_VERSION_META_KEY, 99);
    scheduler.start();
    store.add(stroke('s1'));
    await advance(INK_RECOGNITION_IDLE_MS * 2);
    expect(recognizer.calls).toHaveLength(0);
    expect(readRecord(doc, 'ink1')).toBeUndefined();
    expect(events).toContainEqual({ type: 'skipped', blockId: 'ink1', reason: 'update-required' });
    scheduler.dispose();
  });

  it('asks available() first and waits (no engine run) while it is not ready; rescan retries', async () => {
    const recognizer = fake();
    recognizer.availability = 'needs-consent';
    const { doc, store, scheduler, events } = rig({ recognizer });
    scheduler.start();
    store.add(stroke('s1'));
    await advance(INK_RECOGNITION_IDLE_MS * 3);
    expect(recognizer.calls).toHaveLength(0);
    expect(events).toContainEqual({ type: 'unavailable', blockId: 'ink1', availability: 'needs-consent' });
    recognizer.availability = 'ready';
    scheduler.rescan();
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(recognizer.calls).toHaveLength(1);
    expect(readRecord(doc, 'ink1')).toBeDefined();
    scheduler.dispose();
  });

  it('backs off after a failure (5 s, then 30 s), reports it, and a stroke resets the failure count', async () => {
    const { doc, store, recognizer, scheduler, events } = rig();
    let failures = 2;
    recognizer.reply = async () => {
      if (failures-- > 0) throw new Error('engine crashed');
      return { lines: [{ text: 'finally', strokeIds: [] }] };
    };
    scheduler.start();
    store.add(stroke('s1'));
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(recognizer.calls).toHaveLength(1);
    await advance(4999);
    expect(recognizer.calls).toHaveLength(1);
    await advance(1);
    expect(recognizer.calls).toHaveLength(2);
    await advance(29_999);
    expect(recognizer.calls).toHaveLength(2);
    await advance(1);
    expect(recognizer.calls).toHaveLength(3);
    expect(readRecord(doc, 'ink1')?.lines[0]?.text).toBe('finally');
    expect(events.filter((e) => e.type === 'failed').map((e) => (e as { retryInMs: number | null }).retryInMs)).toEqual([5000, 30_000]);
    scheduler.dispose();
  });

  it('stops retrying after the last backoff step and starts over with the next stroke', async () => {
    const { store, recognizer, scheduler } = rig();
    recognizer.reply = async () => {
      throw new Error('down');
    };
    scheduler.start();
    store.add(stroke('s1'));
    await advance(INK_RECOGNITION_IDLE_MS + 5000 + 30_000 + 120_000 + 600_000 + 1000);
    expect(recognizer.calls).toHaveLength(5);
    await advance(3_600_000);
    expect(recognizer.calls).toHaveLength(5);
    store.add(stroke('s2', 50));
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(recognizer.calls).toHaveLength(6);
    scheduler.dispose();
  });

  it('dispose cancels timers and the run in flight', async () => {
    const { store, recognizer, scheduler } = rig();
    scheduler.start();
    store.add(stroke('s1'));
    scheduler.dispose();
    await advance(INK_RECOGNITION_IDLE_MS * 2);
    expect(recognizer.calls).toHaveLength(0);
  });
});

describe('createSaveSphereExtensions({ inkRecognition })', () => {
  const editors: Editor[] = [];
  afterEach(() => {
    for (const editor of editors.splice(0)) editor.destroy();
  });

  function open(editable: boolean) {
    const doc = createNoteDoc();
    contentFragment(doc).insert(0, nodes('ink1'));
    new InkStore(doc, { container: inkMapName('ink1') }).add(stroke('s1'));
    const recognizer = fake('typed');
    let scheduler: InkRecognitionScheduler | null = null;
    const editor = new Editor({
      element: document.createElement('div'),
      editable,
      extensions: createSaveSphereExtensions({ document: doc, inkRecognition: { recognizer, onScheduler: (s) => (scheduler = s) } }),
    });
    editors.push(editor);
    return { doc, recognizer, editor, scheduler: () => scheduler };
  }

  it('starts a scheduler with the editor: stale ink is recognized after the idle time through the given recognizer object', async () => {
    const { doc, recognizer, scheduler } = open(true);
    await advance(0); // Tiptap emits `create` from a timer
    expect(scheduler()).not.toBeNull();
    await advance(INK_RECOGNITION_IDLE_MS);
    expect(recognizer.calls).toHaveLength(1);
    expect(readRecord(doc, 'ink1')?.lines[0]?.text).toBe('typed 1');
  });

  it('does nothing in a read-only editor and stops with the editor', async () => {
    const { doc, recognizer, editor } = open(false);
    await advance(INK_RECOGNITION_IDLE_MS * 2 + 1);
    expect(recognizer.calls).toHaveLength(0);
    expect(readRecord(doc, 'ink1')).toBeUndefined();
    editor.destroy();
  });
});
