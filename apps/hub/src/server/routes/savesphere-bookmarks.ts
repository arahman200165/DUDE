import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import {
  HUB_SAVESPHERE_ARCHIVE_SETTINGS_PATH, HUB_SAVESPHERE_LINK_FETCH_SETTINGS_PATH, HUB_SAVESPHERE_PATH, SaveSphereArchiveSettings, SaveSphereArchiveSettingsRequest, SaveSphereBookmarkArchiveResponse,
  SaveSphereBookmarkRefetchResponse, SaveSphereBookmarkView, SaveSphereErrorEnvelope, SaveSphereLinkFetchSettings, SaveSphereLinkFetchSettingsRequest,
} from '@dude-devtools/contracts/hub';
import type { OwnerContext } from '../../auth/owner-auth.js';
import { createRequireStepUp } from '../../auth/step-up.js';
import type { ArchiveService } from '../../savesphere/archive/archive-service.js';
import type { LinkFetchService } from '../../savesphere/capture/link-fetch-service.js';
import type { SaveSphereActor } from '../../savesphere/context.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail, saveSphereRefuse } from './savesphere-route-support.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSphereBookmarkRouteOptions {
  requireOwner: Preparer;
  /** The link-fetch service (`HubSaveSphere.linkFetch`), supplied by `run` once `savesphere.db` is open; without it every route answers 409 `unavailable`. */
  linkFetch: () => LinkFetchService | undefined;
  /** The archive service (`HubSaveSphere.archive`); without it the archive routes answer 409 `unavailable`. */
  archive: () => ArchiveService | undefined;
  /** Reads one bookmark with its readable-text snapshot (Milestone 899); without it the read answers 409 `unavailable`. Throws `SaveSphereError` `not-found` for a trashed, unknown or non-bookmark item. */
  view?: () => ((itemId: string) => Promise<SaveSphereBookmarkView>) | undefined;
  now: () => number;
}

const ERRORS = { 400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 404: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope } as const;
const IdParams = Type.Object({ id: Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' }) });

/**
 * The bookmark routes (32-SS3, Milestone 896, PD-190, PD-199). Contracts: `@dude-devtools/contracts/hub` `savesphere-bookmarks.schema.ts`. OWNER only (cookie plus CSRF, or an owner bearer); a device
 * token is 403 and an ingest token 401. They only translate: the service owns the state, the queueing and the audit rows.
 *
 * - `GET /api/v1/savesphere/bookmarks/:id`: the bookmark and its readable-text snapshot as Markdown text (Milestone 899).
 * - `POST /api/v1/savesphere/bookmarks/:id/refetch`: back to `pending` and queued again; answers the bookmark.
 * - `GET|PUT /api/v1/savesphere/settings/link-fetch`: the owner switch for automatic link fetching.
 *
 * "Archive original" (Milestone 897, PD-191; contracts `savesphere-archive.schema.ts`), owner only too:
 * - `POST /api/v1/savesphere/bookmarks/:id/archive`: the per-item request. Queues the job or records at once why it cannot run; answers the bookmark.
 * - `GET /api/v1/savesphere/settings/archive`: the settings (the executables' paths, the size cap, the time limit, the switch).
 * - `PUT /api/v1/savesphere/settings/archive`: replaces them. OWNER PLUS STEP-UP: the paths choose the executables the Hub starts, and saving runs `yt-dlp` once for `--version`.
 *   Audited as `savesphere.settings-changed` (flags and numbers, never a path).
 */
export function registerSaveSphereBookmarkRoutes(app: FastifyInstance, options: SaveSphereBookmarkRouteOptions): void {
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = options.requireOwner;
  const requireStepUp = createRequireStepUp(options.now);
  const actorOf = (request: FastifyRequest): SaveSphereActor => ({ kind: 'owner', id: (request.owner as OwnerContext).ownerId });

  function run(reply: FastifyReply, work: (service: LinkFetchService) => FastifyReply): FastifyReply {
    void reply.header('Cache-Control', 'no-store');
    const service = options.linkFetch();
    if (service === undefined) return saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');
    try { return work(service); } catch (error) { return saveSphereRefuse(reply, error); }
  }

  typed.get(
    `${HUB_SAVESPHERE_PATH}/bookmarks/:id`,
    { preHandler, schema: { params: IdParams, response: { 200: SaveSphereBookmarkView, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const read = options.view?.();
      if (read === undefined) return saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');
      try { return reply.code(200).send(await read(request.params.id)); } catch (error) { return saveSphereRefuse(reply, error); }
    },
  );

  typed.post(
    `${HUB_SAVESPHERE_PATH}/bookmarks/:id/refetch`,
    { preHandler, schema: { params: IdParams, response: { 200: SaveSphereBookmarkRefetchResponse, ...ERRORS } } },
    async (request, reply) => run(reply, (service) => reply.code(200).send(service.refetch(request.params.id, actorOf(request)))),
  );

  typed.get(
    HUB_SAVESPHERE_LINK_FETCH_SETTINGS_PATH,
    { preHandler, schema: { response: { 200: SaveSphereLinkFetchSettings, ...ERRORS } } },
    async (_request, reply) => run(reply, (service) => reply.code(200).send(service.getSettings())),
  );

  typed.put(
    HUB_SAVESPHERE_LINK_FETCH_SETTINGS_PATH,
    { preHandler, schema: { body: SaveSphereLinkFetchSettingsRequest, response: { 200: SaveSphereLinkFetchSettings, ...ERRORS } } },
    async (request, reply) => run(reply, (service) => reply.code(200).send(service.updateSettings(request.body, actorOf(request)))),
  );

  // ---- Archive original (Milestone 897) -----------------------------------------------------------------------------------------------------

  const archive = (reply: FastifyReply): ArchiveService | undefined => {
    void reply.header('Cache-Control', 'no-store');
    return options.archive();
  };
  const unavailable = (reply: FastifyReply): FastifyReply => saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');

  typed.post(
    `${HUB_SAVESPHERE_PATH}/bookmarks/:id/archive`,
    { preHandler, schema: { params: IdParams, response: { 200: SaveSphereBookmarkArchiveResponse, ...ERRORS } } },
    async (request, reply) => {
      const service = archive(reply);
      if (service === undefined) return unavailable(reply);
      try { return reply.code(200).send(service.request(request.params.id, actorOf(request))); } catch (error) { return saveSphereRefuse(reply, error); }
    },
  );

  typed.get(
    HUB_SAVESPHERE_ARCHIVE_SETTINGS_PATH,
    { preHandler, schema: { response: { 200: SaveSphereArchiveSettings, ...ERRORS } } },
    async (_request, reply) => {
      const service = archive(reply);
      if (service === undefined) return unavailable(reply);
      return reply.code(200).send(service.getSettings());
    },
  );

  typed.put(
    HUB_SAVESPHERE_ARCHIVE_SETTINGS_PATH,
    { preHandler: [preHandler, requireStepUp], schema: { body: SaveSphereArchiveSettingsRequest, response: { 200: SaveSphereArchiveSettings, ...ERRORS } } },
    async (request, reply) => {
      const service = archive(reply);
      if (service === undefined) return unavailable(reply);
      try { return reply.code(200).send(await service.updateSettings(request.body, actorOf(request))); } catch (error) { return saveSphereRefuse(reply, error); }
    },
  );
}
