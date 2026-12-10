import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { Db } from '@dude-devtools/sqlite-store';
import {
  GmailConsentParams, GmailConsentRequest, GmailConsentStart, GmailConsentStatus, HUB_SAVESPHERE_GMAIL_CALLBACK_PATH, HUB_SAVESPHERE_GMAIL_CONSENT_PATH, HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH,
  MailConnection, MailConnectionEnabledRequest, MailConnectionLabelRequest, MailConnectionParams, MailConnectionPollResponse, MailConnectionRemoveResponse, MailConnectionsResponse,
  SaveSphereErrorEnvelope,
} from '@dude-devtools/contracts/hub';
import type { OwnerContext } from '../../auth/owner-auth.js';
import { createRequireStepUp } from '../../auth/step-up.js';
import { GmailSetupError } from '../../savesphere/mail/gmail/gmail-connector.js';
import type { GmailConnector } from '../../savesphere/mail/gmail/gmail-connector.js';
import type { OAuthAuthorizations } from '../../hub/oauth-authorization.js';
import { registerOAuthCallbackRoute } from './oauth-callback.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail, saveSphereRefuse } from './savesphere-route-support.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSphereGmailRouteOptions {
  requireOwner: Preparer;
  /** The Gmail connector (`HubSaveSphere.gmail`), supplied by `run` once `savesphere.db` is open; without it every owner route answers 409 `unavailable`. */
  connector: () => GmailConnector | undefined;
  /** The authorization the callback spends: the connector's, or an inert one when there is no connector (the callback then never waits and always refuses). */
  authorizations: OAuthAuthorizations;
  /** `dude-devtools.db` (the callback's throttle and its audit row). */
  db: Db;
  now: () => number;
}

const ERRORS = { 400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 404: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope, 429: SaveSphereErrorEnvelope } as const;

const CALLBACK_AUTHORIZED = 'Gmail is linked. Return to DUDE-DevTools and check the connection in SaveSphere settings; you can close this tab.';
const CALLBACK_REFUSED = 'The authorization was declined, failed or is no longer valid. Return to DUDE-DevTools and start linking Gmail again.';

/**
 * The Gmail connector's routes (32-SS3, Milestone 907, PD-192). Contracts: `@dude-devtools/contracts/hub` `savesphere-gmail.schema.ts`, which documents every route and its credential. Every route but the callback is the
 * OWNER (cookie with CSRF, or bearer); the consent start, the label change and the removal also need step-up. The callback is credential type none and session-less, in the Drive and OneDrive pattern
 * (`oauth-callback.ts`): the single-use `state` of a consent the owner started is its authority, the cross-site exemption applies only while that consent waits, and it can do nothing but finish THAT link.
 * Nothing here logs or returns a token, a message id, a subject or an address.
 */
export function registerSaveSphereGmailRoutes(app: FastifyInstance, options: SaveSphereGmailRouteOptions): void {
  const requireStepUp = createRequireStepUp(options.now);
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = options.requireOwner;
  const actorOf = (request: FastifyRequest): { kind: 'owner'; id: string } => ({ kind: 'owner', id: (request.owner as OwnerContext).ownerId });
  const unavailable = (reply: FastifyReply): FastifyReply => saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');
  const refuse = (reply: FastifyReply, error: unknown): FastifyReply => {
    if (error instanceof GmailSetupError) return saveSphereFail(reply, 409, 'conflict', error.message, 'unavailable');
    return saveSphereRefuse(reply, error);
  };

  registerOAuthCallbackRoute(app, {
    db: options.db, now: options.now, authorizations: options.authorizations, path: HUB_SAVESPHERE_GMAIL_CALLBACK_PATH, auditEvent: 'savesphere.mail-connection-changed', providerName: 'Gmail',
    authorizedText: CALLBACK_AUTHORIZED, refusedText: CALLBACK_REFUSED, auditOutcomes: 'failure',
  });

  typed.get(
    HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH,
    { preHandler, schema: { response: { 200: MailConnectionsResponse, ...ERRORS } } },
    async (_request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      return connector === undefined ? unavailable(reply) : reply.code(200).send(connector.list());
    },
  );

  typed.post(
    HUB_SAVESPHERE_GMAIL_CONSENT_PATH,
    { preHandler: [preHandler, requireStepUp], schema: { body: GmailConsentRequest, response: { 200: GmailConsentStart, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(connector.startConsent(request.body, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.get(
    `${HUB_SAVESPHERE_GMAIL_CONSENT_PATH}/:pendingId`,
    { preHandler, schema: { params: GmailConsentParams, response: { 200: GmailConsentStatus, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      return connector === undefined ? unavailable(reply) : reply.code(200).send(connector.consentStatus(request.params.pendingId));
    },
  );

  typed.post(
    `${HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH}/:id/label`,
    { preHandler: [preHandler, requireStepUp], schema: { params: MailConnectionParams, body: MailConnectionLabelRequest, response: { 200: MailConnection, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(connector.setLabel(request.params.id, request.body.labelName, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.post(
    `${HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH}/:id/enabled`,
    { preHandler, schema: { params: MailConnectionParams, body: MailConnectionEnabledRequest, response: { 200: MailConnection, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(connector.setEnabled(request.params.id, request.body.enabled, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.post(
    `${HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH}/:id/poll`,
    { preHandler, schema: { params: MailConnectionParams, response: { 200: MailConnectionPollResponse, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(await connector.pollNow(request.params.id, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );

  typed.delete(
    `${HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH}/:id`,
    { preHandler: [preHandler, requireStepUp], schema: { params: MailConnectionParams, response: { 200: MailConnectionRemoveResponse, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const connector = options.connector();
      if (connector === undefined) return unavailable(reply);
      try { return reply.code(200).send(await connector.remove(request.params.id, actorOf(request))); } catch (error) { return refuse(reply, error); }
    },
  );
}
