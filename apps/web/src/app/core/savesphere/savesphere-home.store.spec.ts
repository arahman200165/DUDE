import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveSphereHomeStore } from './savesphere-home.store';
import { SaveSphereError } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';
import { createFakeSaveSpherePort, item } from './testing/fake-savesphere-port';

const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const setup = (overrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}) => {
  TestBed.resetTestingModule();
  const port = createFakeSaveSpherePort(overrides);
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: port }] });
  return { port, store: TestBed.inject(SaveSphereHomeStore) };
};

describe('SaveSphereHomeStore', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('reads each section through the port with its own query', async () => {
    const { port, store } = setup({
      listItems: async () => ({ items: [item('a')], nextCursor: 'next' }),
      listNeedsReview: async () => ({ items: [item('r', { needsReview: true })], nextCursor: null }),
    });
    const listItems = vi.spyOn(port, 'listItems');
    const needsReview = vi.spyOn(port, 'listNeedsReview');
    await store.load('recent', 5);
    await store.load('pinned', 99);
    await store.load('review', 4);
    expect(listItems).toHaveBeenNthCalledWith(1, { sort: 'updated', direction: 'desc', limit: 5 });
    expect(listItems).toHaveBeenNthCalledWith(2, { pinned: true, sort: 'updated', direction: 'desc', limit: 20 });
    expect(needsReview).toHaveBeenCalledWith({ limit: 4 });
    expect(store.section('recent')()).toMatchObject({ status: 'loaded', hasMore: true });
    expect(store.section('review')().items.map((i) => i.id)).toEqual(['r']);
  });

  it('never calls the Hub where SaveSphere is unavailable', async () => {
    const { port, store } = setup({ available: false });
    await store.load('recent', 5);
    expect(store.available).toBe(false);
    expect(store.section('recent')().status).toBe('unavailable');
    expect(port.listItems).not.toHaveBeenCalled();
  });

  it('turns a Hub failure into an error state, keeps the other sections, and recovers on retry', async () => {
    let fail = true;
    const { store } = setup({
      listItems: async () => { if (fail) throw new SaveSphereError('unreachable', 'The Hub did not answer.'); return { items: [item('a')], nextCursor: null }; },
    });
    await store.load('recent', 5);
    expect(store.section('recent')()).toMatchObject({ status: 'error', items: [] });
    expect(store.section('recent')().error?.kind).toBe('unreachable');
    expect(store.section('pinned')().status).toBe('idle');
    fail = false;
    await store.load('recent', 5);
    expect(store.section('recent')()).toMatchObject({ status: 'loaded', error: null });
  });

  it('keeps the rows while reloading and drops a superseded answer', async () => {
    const resolvers: ((page: { items: ReturnType<typeof item>[]; nextCursor: null }) => void)[] = [];
    const { store } = setup({ listItems: () => new Promise((r) => { resolvers.push(r as (typeof resolvers)[number]); }) });
    const first = store.load('recent', 5);
    resolvers[0]({ items: [item('old')], nextCursor: null });
    await first;
    const stale = store.load('recent', 5);
    const latest = store.load('recent', 6);
    expect(store.section('recent')().items.map((i) => i.id)).toEqual(['old']);
    resolvers[2]({ items: [item('new')], nextCursor: null });
    await latest;
    resolvers[1]({ items: [item('stale')], nextCursor: null });
    await stale;
    await flush();
    expect(store.section('recent')().items.map((i) => i.id)).toEqual(['new']);
  });
});
