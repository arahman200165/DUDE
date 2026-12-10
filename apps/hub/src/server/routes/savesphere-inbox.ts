import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Type from 'typebox';
import {
  HUB_SAVESPHERE_INBOX_PATHS, SAVESPHERE_ID_PATTERN, SaveSphereErrorEnvelope, SaveSphereInboxBulkResponse, SaveSphereInboxBulkTriageRequest, SaveSphereInboxCount, SaveSphereInboxListQuery,
  SaveSphereInboxListResponse, SaveSphereInboxSnoozeRequest, SaveSphereInboxTriageRequest, SaveSphereInboxTriageResponse,
} from '@dude-devtools/contracts/hub';
import type { OwnerContext } from '../../auth/owner-auth.js';
import { SaveSphereError } from '../../savesphere/context.js';
import type { SaveSphereActor } from '../../savesphere/context.js';
import type { InboxService, InboxTriageOutcome } from '../../savesphere/inbox-service.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail, saveSphereRefuse } from './savesphere-route-support.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSphereInboxRouteOptions {
  requireOwner: Preparer;
  /** The inbox service (`NotesServices.inbox`), supplied by `run` once `savesphere.db` is open; without it every route but the badge count answers 409 `unavailable` (the count answers zeros). */
  inbox: () => InboxService | undefined;
}

const ERRORS = { 400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 404: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope } as const;
const IdParams = Type.Object({ id: Type.String({ pattern: SAVESPHERE_ID_PATTERN }) });

/**
 * The inbox routes (32-SS3, Milestone 898, PD-183, PD-199). Contracts: `@dude-devtools/contracts/hub` `savesphere-inbox.schema.ts`, which lists every route and the list rule. Credential: the OWNER only (owner
 * cookie plus CSRF, or an owner bearer); a device token is 403 (a replica triages through `item.update`) and an ingest token or nothing 401. They only translate: the inbox service owns the
 * rules and writes the `savesphere.inbox-triaged` audit row, one per triage or snooze call (the action and counts, never an id, a title or a name). Every answer is `no-store`.
 *
 * - `GET /api/v1/savesphere/inbox` and `GET /api/v1/savesphere/inbox/count`: the list and the badge.
 * - `POST /api/v1/savesphere/inbox/items/:id/triage`: one action on one item; a refusal (unknown item, a trashed item that cannot be edited, a full notebook) is the usual HTTP error.
 * - `POST /api/v1/savesphere/inbox/triage` and `POST /api/v1/savesphere/inbox/snooze`: the same on up to 200 items, 200 with one result per item (a failed item does not fail the call).
 */
export function registerSaveSphereInboxRoutes(app: FastifyInstance, options: SaveSphereInboxRouteOptions): void {
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = options.requireOwner;
  const actorOf = (request: FastifyRequest): SaveSphereActor => ({ kind: 'owner', id: (request.owner as OwnerContext).ownerId });

  function run(reply: FastifyReply, work: (service: InboxService) => FastifyReply): FastifyReply {
    void reply.header('Cache-Control', 'no-store');
    const service = options.inbox();
    if (service === undefined) return saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');
    try { return work(service); } catch (error) { return saveSphereRefuse(reply, error); }
  }

  const bulk = (outcome: InboxTriageOutcome) => ({
    action: outcome.action,
    results: outcome.results.map(({ itemId, status, reason }) => ({ itemId, status, ...(reason === undefined ? {} : { reason }) })),
    applied: outcome.applied,
    unchanged: outcome.unchanged,
    failed: outcome.failed,
  });

  typed.get(
    HUB_SAVESPHERE_INBOX_PATHS.list,
    { preHandler, schema: { querystring: SaveSphereInboxListQuery, response: { 200: SaveSphereInboxListResponse, ...ERRORS } } },
    async (request, reply) => run(reply, (service) => {
      const { limit, ...rest } = request.query;
      return reply.code(200).send(service.list({ ...rest, ...(limit === undefined ? {} : { limit: Number(limit) }) }));
    }),
  );

  typed.get(
    HUB_SAVESPHERE_INBOX_PATHS.count,
    { preHandler, schema: { response: { 200: SaveSphereInboxCount, ...ERRORS } } },
    async (_request, reply) => {
      // The sidebar badge asks on every page, so a Hub whose SaveSphere store is not open yet answers an empty count (no 409 in every page's console) and the list route says "unavailable".
      if (options.inbox() === undefined) {
        void reply.header('Cache-Control', 'no-store');
        return reply.code(200).send({ total: 0, needsReview: 0, duplicates: 0, snoozed: 0, nextWakeAt: null });
      }
      return run(reply, (service) => reply.code(200).send(service.count()));
    },
  );

  typed.post(
    `${HUB_SAVESPHERE_INBOX_PATHS.list}/items/:id/triage`,
    { preHandler, schema: { params: IdParams, body: SaveSphereInboxTriageRequest, response: { 200: SaveSphereInboxTriageResponse, ...ERRORS } } },
    async (request, reply) => run(reply, (service) => {
      const outcome = service.triage([request.params.id], request.body, actorOf(request));
      const result = outcome.results[0]!;
      // One item: a failure is the usual refusal, not a 200 with a failed row.
      if (result.status === 'failed') throw new SaveSphereError(result.reason ?? 'invalid', result.message ?? 'The item could not be triaged.');
      const item = service.item(request.params.id);
      return reply.code(200).send({ status: result.status, item });
    }),
  );

  typed.post(
    HUB_SAVESPHERE_INBOX_PATHS.triage,
    { preHandler, schema: { body: SaveSphereInboxBulkTriageRequest, response: { 200: SaveSphereInboxBulkResponse, ...ERRORS } } },
    async (request, reply) => run(reply, (service) => {
      const { itemIds, ...input } = request.body;
      return reply.code(200).send(bulk(service.triage(itemIds, input, actorOf(request))));
    }),
  );

  typed.post(
    HUB_SAVESPHERE_INBOX_PATHS.snooze,
    { preHandler, schema: { body: SaveSphereInboxSnoozeRequest, response: { 200: SaveSphereInboxBulkResponse, ...ERRORS } } },
    async (request, reply) => run(reply, (service) => {
      const { itemIds, until } = request.body;
      return reply.code(200).send(bulk(service.triage(itemIds, until === null ? { action: 'unsnooze' } : { action: 'snooze', until }, actorOf(request))));
    }),
  );
}
