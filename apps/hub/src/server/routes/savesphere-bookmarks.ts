import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import {
  HUB_SAVESPHERE_LINK_FETCH_SETTINGS_PATH, HUB_SAVESPHERE_PATH, SaveSphereBookmarkRefetchResponse, SaveSphereErrorEnvelope, SaveSphereLinkFetchSettings, SaveSphereLinkFetchSettingsRequest,
} from '@dude/contracts/hub';
import type { OwnerContext } from '../../auth/owner-auth.js';
import type { LinkFetchService } from '../../savesphere/capture/link-fetch-service.js';
import type { SaveSphereActor } from '../../savesphere/context.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail, saveSphereRefuse } from './savesphere-route-support.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSphereBookmarkRouteOptions {
  requireOwner: Preparer;
  /** The link-fetch service (`HubSaveSphere.linkFetch`), supplied by `run` once `savesphere.db` is open; without it every route answers 409 `unavailable`. */
  linkFetch: () => LinkFetchService | undefined;
}

const ERRORS = { 400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 404: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope } as const;
const IdParams = Type.Object({ id: Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' }) });

/**
 * The bookmark routes (32-SS3, Milestone 896, PD-190, PD-199). Contracts: `@dude/contracts/hub` `savesphere-bookmarks.schema.ts`. OWNER only (cookie plus CSRF, or an owner bearer); a device
 * token is 403 and an ingest token 401. They only translate: the service owns the state, the queueing and the audit rows.
 *
 * - `POST /api/v1/savesphere/bookmarks/:id/refetch`: back to `pending` and queued again; answers the bookmark.
 * - `GET|PUT /api/v1/savesphere/settings/link-fetch`: the owner switch for automatic link fetching.
 */
export function registerSaveSphereBookmarkRoutes(app: FastifyInstance, options: SaveSphereBookmarkRouteOptions): void {
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = options.requireOwner;
  const actorOf = (request: FastifyRequest): SaveSphereActor => ({ kind: 'owner', id: (request.owner as OwnerContext).ownerId });

  function run(reply: FastifyReply, work: (service: LinkFetchService) => FastifyReply): FastifyReply {
    void reply.header('Cache-Control', 'no-store');
    const service = options.linkFetch();
    if (service === undefined) return saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');
    try { return work(service); } catch (error) { return saveSphereRefuse(reply, error); }
  }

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
}
