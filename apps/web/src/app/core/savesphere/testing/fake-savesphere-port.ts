import { vi } from 'vitest';
import type { SaveSphereItem, SaveSphereItemUpdateResult } from '@dude/contracts/hub';
import type { SaveSpherePort } from '../savesphere.port';

export const item = (id: string, overrides: Partial<SaveSphereItem> = {}): SaveSphereItem => ({
  id, type: 'note', title: `Title ${id}`, pinned: false, archived: false, needsReview: false, trashedAt: null, purgeEligible: false, revision: 1,
  createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', collectionIds: [], tags: [], deletedEdit: false, conflictOf: null, createdByDevice: null,
  ...overrides,
});

/** The Hub's answer to an applied edit: the patch laid over the item with the revision bumped. */
export const applied = (base: SaveSphereItem, patch: Partial<SaveSphereItem>): SaveSphereItemUpdateResult => ({
  status: 'applied', item: { ...base, ...patch, revision: base.revision + 1 },
});

/** A scriptable `SaveSpherePort`: every method is a vi.fn with an empty-library default, so a test overrides only what it exercises. */
export function createFakeSaveSpherePort(overrides: Partial<Record<keyof SaveSpherePort, unknown>> = {}) {
  const port = {
    kind: 'hub-web' as const,
    available: true,
    listItems: vi.fn(async (_options?: unknown) => ({ items: [] as SaveSphereItem[], nextCursor: null as string | null })),
    getItem: vi.fn(async (id: string) => item(id)),
    createItem: vi.fn(async (_body: unknown) => item('new')),
    updateItem: vi.fn(async (id: string, body: { basedOnRevision: number; patch: Partial<SaveSphereItem> }) => applied(item(id, { revision: body.basedOnRevision }), body.patch)),
    trashItem: vi.fn(async (id: string) => item(id, { trashedAt: '2026-12-02T10:00:00.000Z', revision: 2 })),
    restoreItem: vi.fn(async (id: string) => item(id, { revision: 3 })),
    resolveReview: vi.fn(async (id: string) => item(id, { needsReview: false, revision: 2 })),
    listNeedsReview: vi.fn(async (_page?: unknown) => ({ items: [] as SaveSphereItem[], nextCursor: null as string | null })),
    collectionTree: vi.fn(async () => ({ collections: [] })),
    listTags: vi.fn(async () => ({ tags: [] })),
    listLinks: vi.fn(async (_id: string) => ({ links: [] })),
    listBacklinks: vi.fn(async (_id: string, _query?: unknown) => ({ links: [], nextCursor: null as string | null })),
    listAttachments: vi.fn(async (_id: string, _options?: unknown) => ({ attachments: [] })),
    ...overrides,
  };
  return port as unknown as SaveSpherePort & typeof port;
}
