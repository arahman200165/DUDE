import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { Db } from '@dude-devtools/sqlite-store';
import {
  GraphConnection, GraphConnectionParams, GraphConnectionPollResponse, GraphConnectionRemoveResponse, GraphConnectionsResponse, GraphConsentParams, GraphConsentRequest, GraphConsentStart, GraphConsentStatus,
  GraphEnabledRequest, GraphFoldersResponse, GraphTeamsRequest, GraphWatchRequest, HUB_SAVESPHERE_GRAPH_CALLBACK_PATH, HUB_SAVESPHERE_GRAPH_CONNECTIONS_PATH, HUB_SAVESPHERE_GRAPH_CONSENT_PATH,
  SaveSphereErrorEnvelope,
} from '@dude-devtools/contracts/hub';
import type { OwnerContext } from '../../auth/owner-auth.js';
import { createRequireStepUp } from '../../auth/step-up.js';
import { GraphRefusal } from '../../savesphere/mail/graph/graph-connector.js';
import type { GraphConnector } from '../../savesphere/mail/graph/graph-connector.js';
import type { OAuthAuthorizations } from '../../hub/oauth-authorization.js';
import { registerOAuthCallbackRoute } from './oauth-callback.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail, saveSphereRefuse } from './savesphere-route-support.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSphereGraphRouteOptions {
  requireOwner: Preparer;
  /** The Graph connector (`HubSaveSphere.graph`), supplied by `run` once `savesphere.db` is open; without it every owner route answers 409 `unavailable`. */
  connector: () => GraphConnector | undefined;
  /** The authorization the callback spends: the connector's, or an inert one when there is no connector (the callback then never waits and always refuses). */
  authorizations: OAuthAuthorizations;
  /** `dude-devtools.db` (the callback's throttle and its audit row). */
  db: Db;
  now: () => number;
}

const ERRORS = { 400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 404: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope, 429: SaveSphereErrorEnvelope } as const;

const CALLBACK_AUTHORIZED = 'Microsoft is linked. Return to DUDE-DevTools and check the connection in SaveSphere settings; you can close this tab.';
const CALLBACK_REFUSED = 'The authorization was declined, failed or is no longer valid. Return to DUDE-DevTools and start linking Microsoft again.';

/**
 * The Microsoft Graph connector's routes (32-SS3, Milestone 908, PD-192). Contracts: `@dude-devtools/contracts/hub` `savesphere-graph.schema.ts`, which documents every route and its credential. Every route but the callback
 * is the OWNER (cookie with CSRF, or bearer); the consent start, the watch (folder or category) change, the Teams toggle and the removal also need step-up; pause/resume and poll-now do not. The callback is credential
 * type none and session-less, in the Drive, OneDrive and Gmail pattern (`oauth-callback.ts`): the single-use `state` of a consent the owner started is its authority, the cross-site exemption applies only while that
 * consent waits, and it can do nothing but finish THAT link. Nothing here logs or returns a token, a message id, a subject, an address or a tenant id of a mail.
 */
export function registerSaveSphereGraphRoutes(app: FastifyInstance, options: SaveSphereGraphRouteOptions): void {
  const requireStepUp = createRequireStepUp(options.now);
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = options.requireOwner;
  const actorOf = (request: FastifyRequest): { kind: 'owner'; id: string } => ({ kind: 'owner', id: (request.owner as OwnerContext).ownerId });
  const unavailable = (reply: FastifyReply): FastifyReply => saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');
  const refuse = (reply: FastifyReply, error: unknown): FastifyReply => {
    if (error instanceof GraphRefusal) return saveSphereFail(reply, error.status, error.status === 400 ? 'bad-request' : 'conflict', error.message, error.reason);
    return saveSphereRefuse(reply, error);
  };
  const base = HUB_SAVESPHERE_GRAPH_CONNECTIONS_PATH;

  registerOAuthCallbackRoute(app, {
    db: options.db, now: options.now, authorizations: options.authorizations, path: HUB_SAVESPHERE_GRAPH_CALLBACK_PATH, auditEvent: 'savesphere.mail-connection-changed', providerName: 'Microsoft',
    authorizedText: CALLBACK_AUTHORIZED, refusedText: CALLBACK_REFUSED, auditOutcomes: 'failure',
  });

  typed.get(
    base,
    { preHandler, schema: { response: { 200: GraphConnectionsResponse, ...ERRORS } } },
    async (_request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      return connector === undefined ? unavailable(reply) : reply.code(200).send(connector.list());
    },
  );

  typed.post(
    HUB_SAVESPHERE_GRAPH_CONSENT_PATH,
    { preHandler: [preHandler, requireStepUp], schema: { body: GraphConsentRequest, response: { 200: GraphConsentStart, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(connector.startConsent(request.body, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.get(
    `${HUB_SAVESPHERE_GRAPH_CONSENT_PATH}/:pendingId`,
    { preHandler, schema: { params: GraphConsentParams, response: { 200: GraphConsentStatus, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      return connector === undefined ? unavailable(reply) : reply.code(200).send(connector.consentStatus(request.params.pendingId));
    },
  );

  typed.get(
    `${base}/:id/folders`,
    { preHandler, schema: { params: GraphConnectionParams, response: { 200: GraphFoldersResponse, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(await connector.listFolders(request.params.id)); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.post(
    `${base}/:id/watch`,
    { preHandler: [preHandler, requireStepUp], schema: { params: GraphConnectionParams, body: GraphWatchRequest, response: { 200: GraphConnection, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(connector.setWatch(request.params.id, request.body, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.post(
    `${base}/:id/teams`,
    { preHandler: [preHandler, requireStepUp], schema: { params: GraphConnectionParams, body: GraphTeamsRequest, response: { 200: GraphConnection, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(connector.setTeams(request.params.id, request.body, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.post(
    `${base}/:id/enabled`,
    { preHandler, schema: { params: GraphConnectionParams, body: GraphEnabledRequest, response: { 200: GraphConnection, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(connector.setEnabled(request.params.id, request.body.enabled, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.post(
    `${base}/:id/poll`,
    { preHandler, schema: { params: GraphConnectionParams, response: { 200: GraphConnectionPollResponse, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(await connector.pollNow(request.params.id, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.delete(
    `${base}/:id`,
    { preHandler: [preHandler, requireStepUp], schema: { params: GraphConnectionParams, response: { 200: GraphConnectionRemoveResponse, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(await connector.remove(request.params.id, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );
}
