import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import {
  HUB_SAVESPHERE_IMAP_CONNECTIONS_PATH, ImapConnection, ImapConnectionParams, ImapConnectionPollResponse, ImapConnectionRemoveResponse, ImapConnectionsResponse, ImapCreateRequest, ImapEnabledRequest,
  ImapFoldersResponse, ImapSetFolderRequest, SaveSphereErrorEnvelope,
} from '@dude-devtools/contracts/hub';
import type { OwnerContext } from '../../auth/owner-auth.js';
import { createRequireStepUp } from '../../auth/step-up.js';
import { ImapRefusal } from '../../savesphere/mail/imap/imap-connector.js';
import type { ImapConnector } from '../../savesphere/mail/imap/imap-connector.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail, saveSphereRefuse } from './savesphere-route-support.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSphereImapRouteOptions {
  requireOwner: Preparer;
  /** The IMAP connector (`HubSaveSphere.imap`), supplied by `run` once `savesphere.db` is open; without it every route answers 409 `unavailable`. */
  connector: () => ImapConnector | undefined;
  now: () => number;
}

const ERRORS = { 400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 404: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope, 429: SaveSphereErrorEnvelope } as const;

/**
 * The IMAP connector's routes (32-SS3, Milestone 909, PD-192). Contracts: `@dude-devtools/contracts/hub` `savesphere-imap.schema.ts`, which documents every route and its credential. EVERY route is the OWNER (cookie with
 * CSRF, or bearer; a device token is 403 and an ingest token 401); creating a connection (the one request that carries the app password), changing the folder and removing a connection also need step-up;
 * pause/resume, poll-now, the folder list and the connection list do not. There is no callback and no session-less route. Nothing here logs or returns the password, the user name, a folder or message the
 * server named, or the server's own text: failures are the closed `imap-*` reasons or the connector's own words. The password lives in the request body for the one call and nowhere else.
 */
export function registerSaveSphereImapRoutes(app: FastifyInstance, options: SaveSphereImapRouteOptions): void {
  const requireStepUp = createRequireStepUp(options.now);
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = options.requireOwner;
  const actorOf = (request: FastifyRequest): { kind: 'owner'; id: string } => ({ kind: 'owner', id: (request.owner as OwnerContext).ownerId });
  const unavailable = (reply: FastifyReply): FastifyReply => saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');
  const refuse = (reply: FastifyReply, error: unknown): FastifyReply => {
    if (error instanceof ImapRefusal) return saveSphereFail(reply, error.status, error.status === 400 ? 'bad-request' : 'conflict', error.message, error.reason);
    return saveSphereRefuse(reply, error);
  };
  const base = HUB_SAVESPHERE_IMAP_CONNECTIONS_PATH;

  typed.get(
    base,
    { preHandler, schema: { response: { 200: ImapConnectionsResponse, ...ERRORS } } },
    async (_request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      return connector === undefined ? unavailable(reply) : reply.code(200).send(connector.list());
    },
  );

  typed.post(
    base,
    { preHandler: [preHandler, requireStepUp], schema: { body: ImapCreateRequest, response: { 200: ImapConnection, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(await connector.create(request.body, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.get(
    `${base}/:id/folders`,
    { preHandler, schema: { params: ImapConnectionParams, response: { 200: ImapFoldersResponse, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(await connector.listFolders(request.params.id)); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.post(
    `${base}/:id/folder`,
    { preHandler: [preHandler, requireStepUp], schema: { params: ImapConnectionParams, body: ImapSetFolderRequest, response: { 200: ImapConnection, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(await connector.setFolder(request.params.id, request.body, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.post(
    `${base}/:id/enabled`,
    { preHandler, schema: { params: ImapConnectionParams, body: ImapEnabledRequest, response: { 200: ImapConnection, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(connector.setEnabled(request.params.id, request.body.enabled, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.post(
    `${base}/:id/poll`,
    { preHandler, schema: { params: ImapConnectionParams, response: { 200: ImapConnectionPollResponse, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(await connector.pollNow(request.params.id, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.delete(
    `${base}/:id`,
    { preHandler: [preHandler, requireStepUp], schema: { params: ImapConnectionParams, response: { 200: ImapConnectionRemoveResponse, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(await connector.remove(request.params.id, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );
}
