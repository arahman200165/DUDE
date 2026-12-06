import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandSource, PaletteCommand } from '../../shared/models/command-source.model';
import { ASYNC_COMMAND_DEBOUNCE_MS, AsyncCommandSearch } from './async-command-search';

const command = (id: string): PaletteCommand => ({ id, kind: 'savesphere', title: id, execute: () => undefined });
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

type Search = NonNullable<CommandSource['searchCommands']>;
const source = (searchCommands?: Search): CommandSource => ({ commands: () => [], ...(searchCommands ? { searchCommands } : {}) });

describe('AsyncCommandSearch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('waits for a pause in typing and asks once for the last text', async () => {
    const search = vi.fn<Search>(async (q) => [command(`hit:${q}`)]);
    const async = new AsyncCommandSearch(() => [source(search)]);
    async.setQuery('ab');
    await vi.advanceTimersByTimeAsync(ASYNC_COMMAND_DEBOUNCE_MS - 50);
    async.setQuery('abc');
    expect(async.pending()).toBe(true);
    await vi.advanceTimersByTimeAsync(ASYNC_COMMAND_DEBOUNCE_MS - 1);
    expect(search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][0]).toBe('abc');
    expect(async.results().map((c) => c.id)).toEqual(['hit:abc']);
    expect(async.pending()).toBe(false);
  });

  it('never asks for a blank or too-short query, and clears earlier results', async () => {
    const search = vi.fn<Search>(async () => [command('x')]);
    const async = new AsyncCommandSearch(() => [source(search)]);
    async.setQuery('hello');
    await vi.advanceTimersByTimeAsync(ASYNC_COMMAND_DEBOUNCE_MS);
    await flush();
    expect(async.results()).toHaveLength(1);
    async.setQuery('h');
    expect(async.results()).toEqual([]);
    expect(async.pending()).toBe(false);
    async.setQuery('   ');
    await vi.advanceTimersByTimeAsync(ASYNC_COMMAND_DEBOUNCE_MS * 2);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('does nothing when no source has an asynchronous path (commands() consumers are unaffected)', async () => {
    const async = new AsyncCommandSearch(() => [source()]);
    async.setQuery('anything');
    expect(async.pending()).toBe(false);
    expect(async.results()).toEqual([]);
  });

  it('aborts the previous request when a newer query is typed and drops its late answer', async () => {
    const resolvers: ((c: readonly PaletteCommand[]) => void)[] = [];
    const signals: AbortSignal[] = [];
    const search = vi.fn<Search>((_q, signal) => new Promise((resolve) => { signals.push(signal); resolvers.push(resolve); }));
    const async = new AsyncCommandSearch(() => [source(search)]);
    async.setQuery('first');
    await vi.advanceTimersByTimeAsync(ASYNC_COMMAND_DEBOUNCE_MS);
    async.setQuery('second');
    expect(signals[0].aborted).toBe(true);
    expect(async.results()).toEqual([]);
    await vi.advanceTimersByTimeAsync(ASYNC_COMMAND_DEBOUNCE_MS);
    expect(signals[1].aborted).toBe(false);
    resolvers[1]([command('new')]);
    await flush();
    resolvers[0]([command('stale')]);
    await flush();
    expect(async.results().map((c) => c.id)).toEqual(['new']);
    expect(async.pending()).toBe(false);
  });

  it('drops a stale answer that arrives while the new query is still waiting out its pause', async () => {
    let resolve!: (c: readonly PaletteCommand[]) => void;
    const search = vi.fn<Search>(() => new Promise((r) => { resolve = r; }));
    const async = new AsyncCommandSearch(() => [source(search)]);
    async.setQuery('first');
    await vi.advanceTimersByTimeAsync(ASYNC_COMMAND_DEBOUNCE_MS);
    async.setQuery('second');
    resolve([command('stale')]);
    await flush();
    expect(async.results()).toEqual([]);
    expect(async.pending()).toBe(true);
  });

  it('treats a rejecting or throwing provider as no results and keeps the others', async () => {
    const good = source(async () => [command('good')]);
    const rejects = source(async () => { throw new Error('boom'); });
    const throws = source(() => { throw new Error('sync boom'); });
    const async = new AsyncCommandSearch(() => [rejects, good, throws]);
    async.setQuery('query');
    await vi.advanceTimersByTimeAsync(ASYNC_COMMAND_DEBOUNCE_MS);
    await flush();
    expect(async.results().map((c) => c.id)).toEqual(['good']);
    expect(async.pending()).toBe(false);
  });

  it('shows each provider as it answers, in provider order, and stays pending until all have', async () => {
    let slow!: (c: readonly PaletteCommand[]) => void;
    const first = source(() => new Promise((r) => { slow = r; }));
    const second = source(async () => [command('fast')]);
    const async = new AsyncCommandSearch(() => [first, second]);
    async.setQuery('query');
    await vi.advanceTimersByTimeAsync(ASYNC_COMMAND_DEBOUNCE_MS);
    await flush();
    expect(async.results().map((c) => c.id)).toEqual(['fast']);
    expect(async.pending()).toBe(true);
    slow([command('slow')]);
    await flush();
    expect(async.results().map((c) => c.id)).toEqual(['slow', 'fast']);
    expect(async.pending()).toBe(false);
  });

  it('dispose cancels the timer and the request and empties the results', async () => {
    const search = vi.fn<Search>(async () => [command('x')]);
    const async = new AsyncCommandSearch(() => [source(search)]);
    async.setQuery('query');
    async.dispose();
    await vi.advanceTimersByTimeAsync(ASYNC_COMMAND_DEBOUNCE_MS * 2);
    expect(search).not.toHaveBeenCalled();
    expect(async.pending()).toBe(false);
  });
});
