import { createCollectionsService } from './collections-service.js';
import type { CollectionsService } from './collections-service.js';
import { createSaveSphereContext } from './context.js';
import type { SaveSphereContext, SaveSphereContextOptions } from './context.js';
import { createItemsService } from './items-service.js';
import type { ItemsService } from './items-service.js';
import { createLinksService } from './links-service.js';
import type { LinksService } from './links-service.js';
import { createMetadataOpApplier } from './metadata-ops.js';
import type { MetadataOpApplier } from './metadata-ops.js';
import { createTagsService } from './tags-service.js';
import type { TagsService } from './tags-service.js';

export * from './change-feed.js';
export * from './collections-service.js';
export * from './context.js';
export * from './items-service.js';
export * from './links-service.js';
export * from './metadata-ops.js';
export * from './tags-service.js';

export interface NotesServices {
  ctx: SaveSphereContext;
  items: ItemsService;
  collections: CollectionsService;
  tags: TagsService;
  links: LinksService;
  ops: MetadataOpApplier;
}

/** The notes-core services over one open `savesphere.db`, sharing a clock, an id source and the audit drain (32-SS2, Milestone 865). */
export function createNotesServices(options: SaveSphereContextOptions): NotesServices {
  const ctx = createSaveSphereContext(options);
  const items = createItemsService(ctx);
  const collections = createCollectionsService(ctx);
  const tags = createTagsService(ctx);
  const links = createLinksService(ctx);
  return { ctx, items, collections, tags, links, ops: createMetadataOpApplier(ctx, { items, collections, tags, links }) };
}
