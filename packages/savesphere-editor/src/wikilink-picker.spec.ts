import { describe, expect, it, vi } from 'vitest';
import {
  PICKER_CREATE_FAILED, PICKER_QUERY_MAX, PICKER_RESULT_MAX, buildEntries, createPickerController, detectTrigger, pickerKeyAction, wrapIndex,
  type PickerChoice, type PickerItem, type PickerView,
} from './wikilink-picker.js';

const items = (...titles: string[]): PickerItem[] => titles.map((title, index) => ({ id: `id${index}`, title }));

describe('detectTrigger', () => {
  it('finds an open [[ at the end of the text', () => {
    expect(detectTrigger('see [[Proj')).toEqual({ offset: 4, query: 'Proj' });
    expect(detectTrigger('[[')).toEqual({ offset: 0, query: '' });
    expect(detectTrigger('a [[two words')).toEqual({ offset: 2, query: 'two words' });
  });

  it('ignores closed links, single brackets, three brackets and line breaks', () => {
    expect(detectTrigger('plain text')).toBeNull();
    expect(detectTrigger('a [b')).toBeNull();
    expect(detectTrigger('[[done]]')).toBeNull();
    expect(detectTrigger('[[done]] and [[next')).toEqual({ offset: 13, query: 'next' });
    expect(detectTrigger('[[[x')).toBeNull();
    expect(detectTrigger('[[a\nb')).toBeNull();
    expect(detectTrigger('[[a|b#^c]')).toBeNull();
  });

  it('stops following a query that is too long to be a title lookup', () => {
    expect(detectTrigger(`[[${'x'.repeat(PICKER_QUERY_MAX)}`)).not.toBeNull();
    expect(detectTrigger(`[[${'x'.repeat(PICKER_QUERY_MAX + 1)}`)).toBeNull();
  });
});

describe('buildEntries', () => {
  it('lists the results and offers Create for a title nothing matches exactly', () => {
    expect(buildEntries('Plan', items('Plan B', 'Planning'))).toEqual([
      { kind: 'item', id: 'id0', title: 'Plan B' }, { kind: 'item', id: 'id1', title: 'Planning' }, { kind: 'create', title: 'Plan' },
    ]);
  });

  it('offers no Create for an empty query or an exact (case-insensitive) match', () => {
    expect(buildEntries('', items('Recent')).map((e) => e.kind)).toEqual(['item']);
    expect(buildEntries('  plan b ', items('Plan B')).map((e) => e.kind)).toEqual(['item']);
  });

  it('caps the listed items', () => {
    const many = items(...Array.from({ length: 20 }, (_, i) => `T${i}`));
    expect(buildEntries('', many)).toHaveLength(PICKER_RESULT_MAX);
  });

  it('trims the title it would create', () => {
    expect(buildEntries('  New one ', [])).toEqual([{ kind: 'create', title: 'New one' }]);
  });
});

describe('keys', () => {
  it('maps the keys the picker owns and wraps the selection', () => {
    expect(['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape', 'a'].map(pickerKeyAction)).toEqual(['down', 'up', 'choose', 'choose', 'dismiss', null]);
    expect(wrapIndex(0, -1, 3)).toBe(2);
    expect(wrapIndex(2, 1, 3)).toBe(0);
    expect(wrapIndex(0, 1, 0)).toBe(-1);
  });
});

/** A controller over a fake clock and a scriptable search. */
function harness(search: (query: string) => Promise<readonly PickerItem[]> = async () => []) {
  const views: (PickerView | null)[] = [];
  const chosen: PickerChoice[] = [];
  const timers: { run: () => void; ms: number; live: boolean }[] = [];
  const searchItems = vi.fn(search);
  const createNote = vi.fn(async (title: string): Promise<PickerItem | null> => ({ id: 'created', title }));
  const onDismiss = vi.fn();
  const controller = createPickerController({
    searchItems, createNote, onDismiss,
    onChoose: (choice) => chosen.push(choice),
    onView: (view) => views.push(view),
    debounceMs: 150,
    setTimer: (run, ms) => {
      const timer = { run, ms, live: true };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as { live: boolean }).live = false;
    },
  });
  const last = (): PickerView | null => views.at(-1) ?? null;
  const fire = (): void => timers.filter((t) => t.live).forEach((t) => { t.live = false; t.run(); });
  const settle = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); };
  return { controller, views, chosen, searchItems, createNote, onDismiss, last, fire, settle };
}

describe('createPickerController', () => {
  it('searches at once on open, then debounces later keystrokes and ignores the same query', async () => {
    const h = harness(async (q) => items(`${q}-hit`));
    h.controller.update({ offset: 0, query: '' });
    expect(h.searchItems).toHaveBeenCalledTimes(1);
    await h.settle();
    expect(h.last()?.entries).toEqual([{ kind: 'item', id: 'id0', title: '-hit' }]);
    expect(h.last()?.status).toBe('ready');

    h.controller.update({ offset: 0, query: 'a' });
    h.controller.update({ offset: 0, query: 'ab' });
    expect(h.searchItems).toHaveBeenCalledTimes(1); // nothing yet: debounced
    expect(h.last()?.status).toBe('loading');
    expect(h.last()?.entries.some((e) => e.kind === 'item')).toBe(true); // the previous answer stays up meanwhile
    h.fire();
    expect(h.searchItems).toHaveBeenCalledTimes(2);
    expect(h.searchItems).toHaveBeenLastCalledWith('ab');
    await h.settle();
    expect(h.last()?.entries[0]).toEqual({ kind: 'item', id: 'id0', title: 'ab-hit' });

    const calls = h.views.length;
    h.controller.update({ offset: 0, query: 'ab' });
    expect(h.views).toHaveLength(calls);
  });

  it('drops an answer that a newer query superseded', async () => {
    const resolvers: ((value: PickerItem[]) => void)[] = [];
    const h = harness(() => new Promise((resolve) => resolvers.push(resolve)));
    h.controller.update({ offset: 0, query: 'a' });
    h.controller.update({ offset: 0, query: 'ab' });
    h.fire();
    resolvers[1]!(items('newer'));
    await h.settle();
    resolvers[0]!(items('older'));
    await h.settle();
    expect(h.last()?.entries[0]).toMatchObject({ title: 'newer' });
  });

  it('shows an error state with Create still offered, and recovers on the next query', async () => {
    let fail = true;
    const h = harness(async () => {
      if (fail) throw new Error('down');
      return items('Back');
    });
    h.controller.update({ offset: 0, query: 'Back' });
    await h.settle();
    expect(h.last()).toMatchObject({ status: 'error', entries: [{ kind: 'create', title: 'Back' }] });
    fail = false;
    h.controller.update({ offset: 0, query: 'Back2' });
    h.fire();
    await h.settle();
    expect(h.last()?.status).toBe('ready');
  });

  it('moves with the arrows (wrapping), chooses with Enter and reports the item', async () => {
    const h = harness(async () => items('One', 'Two'));
    h.controller.update({ offset: 0, query: '' });
    await h.settle();
    expect(h.last()?.selected).toBe(0);
    expect(h.controller.handleKey('ArrowUp')).toBe(true);
    expect(h.last()?.selected).toBe(1);
    expect(h.controller.handleKey('ArrowDown')).toBe(true);
    expect(h.controller.handleKey('ArrowDown')).toBe(true);
    expect(h.last()?.selected).toBe(1);
    expect(h.controller.handleKey('Enter')).toBe(true);
    expect(h.chosen).toEqual([{ entry: { kind: 'item', id: 'id1', title: 'Two' }, targetItemId: 'id1', title: 'Two' }]);
    expect(h.controller.handleKey('x')).toBe(false);
  });

  it('hover changes the selection and click chooses by index', async () => {
    const h = harness(async () => items('One', 'Two'));
    h.controller.update({ offset: 0, query: '' });
    await h.settle();
    h.controller.hover(1);
    expect(h.last()?.selected).toBe(1);
    h.controller.choose(0);
    expect(h.chosen[0]?.targetItemId).toBe('id0');
  });

  it('creates a note through the host and reports it; a failed create keeps the picker open with a fixed sentence', async () => {
    const h = harness(async () => []);
    h.controller.update({ offset: 0, query: 'Fresh idea' });
    await h.settle();
    expect(h.last()?.entries).toEqual([{ kind: 'create', title: 'Fresh idea' }]);
    expect(h.controller.handleKey('Enter')).toBe(true);
    expect(h.createNote).toHaveBeenCalledWith('Fresh idea');
    await h.settle();
    expect(h.chosen[0]).toMatchObject({ targetItemId: 'created', title: 'Fresh idea' });

    const failing = harness(async () => []);
    failing.createNote.mockResolvedValueOnce(null);
    failing.controller.update({ offset: 0, query: 'Nope' });
    await failing.settle();
    failing.controller.handleKey('Enter');
    await failing.settle();
    expect(failing.chosen).toEqual([]);
    expect(failing.last()?.message).toBe(PICKER_CREATE_FAILED);
    expect(failing.controller.isOpen).toBe(true);
  });

  it('lets Enter and Tab through when nothing is listed, and Escape asks the host to dismiss', async () => {
    const h = harness(async () => []);
    h.controller.update({ offset: 0, query: '' });
    await h.settle();
    expect(h.last()?.entries).toEqual([]);
    expect(h.controller.handleKey('Enter')).toBe(false);
    expect(h.controller.handleKey('ArrowDown')).toBe(false);
    expect(h.controller.handleKey('Escape')).toBe(true);
    expect(h.onDismiss).toHaveBeenCalledTimes(1);
  });

  it('closes when the trigger goes away and ignores an answer that arrives after', async () => {
    let resolve!: (value: PickerItem[]) => void;
    const h = harness(() => new Promise((r) => { resolve = r; }));
    h.controller.update({ offset: 0, query: 'x' });
    h.controller.update(null);
    expect(h.last()).toBeNull();
    expect(h.controller.isOpen).toBe(false);
    resolve(items('late'));
    await h.settle();
    expect(h.last()).toBeNull();
    expect(h.controller.handleKey('Enter')).toBe(false);
  });
});
