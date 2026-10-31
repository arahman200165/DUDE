import type { Db } from '@dude/sqlite-store';
import type { AuditInput } from '../../security/audit.js';
import { createSaveSphereContext, iso } from '../context.js';
import type { SaveSphereContext } from '../context.js';
import { createLinksService } from '../links-service.js';
import type { LinksService } from '../links-service.js';
import { createDocStore } from './doc-store.js';
import type { DocStore, DocStoreOptions } from './doc-store.js';
import type { DocHost } from './materializer.js';

/**
 * The doc store's host dependencies bound to the notes-core services (32-SS2, Milestone 866). `docs/` itself never imports a service: the
 * store and the materializer only know `DocHost`, so they are specced with fakes and the bindings live here.
 *
 * TODO(Milestone 867): `appendDocFeed` inserts the `doc` feed row directly because `FEED_ENTITY_KINDS` in `../change-feed.ts` has no `doc` kind
 * yet. Add `'doc'` there and call `appendFeed(ctx.db, { kind: 'doc', ... })` instead (a `doc` row is an upsert whose `revision` is the
 * document's newest update number; it carries no tombstone and replicas pull `afterSeq` from `GET .../updates`).
 */
export function createDocHost(ctx: SaveSphereContext, links: Pick<LinksService, 'replaceDerivedLinks'>): DocHost {
  return {
    replaceDerivedLinks: (itemId, derived, at) => { links.replaceDerivedLinks(itemId, derived, at); },
    appendDocFeed: (entry) => {
      ctx.db.prepare('INSERT INTO change_feed(entity_kind, entity_id, op, revision, at, device_id) VALUES(?, ?, ?, ?, ?, ?)')
        .run('doc', entry.itemId, 'upsert', entry.seq, iso(entry.at), entry.deviceId);
    },
  };
}

export interface DocServicesOptions extends Omit<DocStoreOptions, 'db' | 'host' | 'now'> {
  ctx: SaveSphereContext;
  links: Pick<LinksService, 'replaceDerivedLinks'>;
}

/** The document store over the shared context (one database, one clock) and the links service. */
export function createDocServices(options: DocServicesOptions): DocStore {
  const { ctx, links, ...rest } = options;
  return createDocStore({ ...rest, db: ctx.db, now: ctx.now, host: createDocHost(ctx, links), newId: rest.newId ?? ctx.newId });
}

export interface HubDocStoreOptions extends Omit<DocServicesOptions, 'ctx' | 'links' | 'audit'> {
  /** The open `savesphere.db`. */
  db: Db;
  /** Writes an audit row into `dude.db` (document audit events are written directly: they describe no savesphere.db change that must commit with them). */
  auditWriter: (input: AuditInput) => void;
}

/**
 * The store `run` hands to the server: its own context and links service over the open `savesphere.db`. Milestone 867 may replace the
 * private context with the shared `NotesServices` one (`createDocServices`), which changes nothing for callers.
 */
export function createHubDocStore(options: HubDocStoreOptions): DocStore {
  const { db, auditWriter, ...rest } = options;
  const ctx = createSaveSphereContext({ db, ...(rest.newId ? { newId: rest.newId } : {}) });
  return createDocServices({
    ...rest, ctx, links: createLinksService(ctx),
    audit: (event) => auditWriter({
      event: event.event,
      outcome: event.outcome,
      actorKind: event.deviceId === null ? 'owner' : 'device',
      ...(event.deviceId === null ? {} : { actorId: event.deviceId }),
      detail: event.detail,
      now: event.at,
    }),
  });
}
