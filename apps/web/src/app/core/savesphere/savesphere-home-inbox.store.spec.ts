import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { SaveSphereHomeInboxStore } from './savesphere-home-inbox.store';
import { SaveSphereError } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';
import { createFakeSaveSpherePort, inboxEntry, item } from './testing/fake-savesphere-port';

const setup = (overrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}) => {
  TestBed.resetTestingModule();
  const port = createFakeSaveSpherePort(overrides);
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: port }] });
  return { port, store: TestBed.inject(SaveSphereHomeInboxStore) };
};

describe('SaveSphereHomeInboxStore', () => {
  it('reads the count and the latest items for the all tab with snoozed hidden', async () => {
    const { port, store } = setup({
      inboxCount: vi.fn(async () => ({ total: 7, needsReview: 1, duplicates: 0, snoozed: 0, nextWakeAt: null })),
      inboxList: vi.fn(async (_options?: unknown) => ({ entries: [inboxEntry(item('a'))], nextCursor: null as string | null })),
    });
    await store.load(4);
    expect(port.inboxList).toHaveBeenCalledWith({ tab: 'all', snoozed: 'hide', limit: 4 });
    expect(store.inbox()).toMatchObject({ status: 'loaded', count: { total: 7 } });
    expect(store.inbox().entries.map((e) => e.item.id)).toEqual(['a']);
  });

  it('never calls the Hub without an inbox', async () => {
    const { port, store } = setup({ capabilities: { history: false, purge: false, markReviewed: false, vault: false, inbox: false } });
    await store.load(5);
    expect(store.inbox().status).toBe('unavailable');
    expect(port.inboxList).not.toHaveBeenCalled();
  });

  it('turns a failure into an error state and recovers on retry', async () => {
    let fail = true;
    const { store } = setup({
      inboxList: async () => {
        if (fail) throw new SaveSphereError('unreachable', 'down');
        return { entries: [], nextCursor: null };
      },
    });
    await store.load(5);
    expect(store.inbox()).toMatchObject({ status: 'error', entries: [] });
    fail = false;
    await store.load(5);
    expect(store.inbox().status).toBe('loaded');
  });
});
