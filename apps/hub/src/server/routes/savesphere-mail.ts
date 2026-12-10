import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Value } from 'typebox/value';
import {
  HUB_INGEST_MAIL_PATH, HUB_SAVESPHERE_MAIL_ALLOWLIST_PATH, HUB_SAVESPHERE_MAIL_SETTINGS_PATH, MAIL_INGEST_CONTENT_TYPE, MAIL_INGEST_HEADERS, MAIL_INGEST_MAX_BYTES, MailAllowlistResponse,
  MailAllowlistUpdateRequest, MailIngestHeaders, MailIngestResponse, MailSettingsResponse, SaveSphereErrorEnvelope,
} from '@dude-devtools/contracts/hub';
import type { OwnerContext } from '../../auth/owner-auth.js';
import { createRequireStepUp } from '../../auth/step-up.js';
import { MailTransientError } from '../../savesphere/mail/mail-ingest-service.js';
import type { MailIngestService } from '../../savesphere/mail/mail-ingest-service.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail, saveSphereRefuse } from './savesphere-route-support.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSphereMailRouteOptions {
  requireOwner: Preparer;
  /** An ingest token holding `ingest:mail` (`createRequireIngest(...)('ingest:mail')`). It runs as an `onRequest` hook: the credential is settled BEFORE the 25 MiB body is read. */
  requireIngest: Preparer;
  /** The mail ingest service (`HubSaveSphere.mailIngest`), supplied by `run` once `savesphere.db` is open; without it every route answers 409 (503 for the Worker's route, so it retries). */
  mail: () => MailIngestService | undefined;
  now: () => number;
}

const ERRORS = {
  400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope, 413: SaveSphereErrorEnvelope, 429: SaveSphereErrorEnvelope,
  503: SaveSphereErrorEnvelope,
} as const;

/** What a Worker waits before it retries after a transient Hub failure (only advice: Cloudflare gives the sender the temporary failure). */
const TRANSIENT_RETRY_AFTER_SECONDS = '30';

/**
 * The mail routes (32-SS3, Milestone 905 part B, PD-192). Contracts: `@dude-devtools/contracts/hub` `savesphere-mail.schema.ts`. All decisions live in the `MailIngestService`; these only translate.
 *
 * - `POST /api/v1/ingest/mail`: an INGEST TOKEN with `ingest:mail` ONLY (a capture or upload token is 403). The body is the raw `message/rfc822` message, parsed by a content-type parser registered
 *   in this route's own Fastify scope (it removes the JSON parser there, so nothing else is accepted) with its OWN body limit of 25 MiB (Email Routing's maximum); every other route keeps 64 KiB.
 *   The token is checked in `onRequest`, before a byte of the body is read. The Worker's headers are checked after it: `x-dude-raw-size` must equal the body's byte count (else 400), and
 *   `x-dude-cf-auth` is the Worker's verdict, trusted here and nowhere else. A message the Hub drops answers 200 `dropped` with a closed reason (no backscatter); the first capture of a
 *   message answers 201 `accepted`, a replay of its Message-ID 200 `accepted` with `duplicate: true`. 503 is a TRANSIENT Hub failure (the Worker throws and the sender retries), 413 only a
 *   body over 25 MiB, 429 carries `Retry-After`. Nothing here logs an address, a subject, a body or the token.
 * - `GET|PUT /api/v1/savesphere/settings/mail-allowlist`: the owner's sender allowlist; the PUT needs step-up and REPLACES the list.
 * - `GET /api/v1/savesphere/settings/mail`: the allowlist size and the counters (accepted, duplicates, dropped by reason, unparseable, last received): the owner-visible record of dropped mail.
 */
export function registerSaveSphereMailRoutes(app: FastifyInstance, options: SaveSphereMailRouteOptions): void {
  const requireStepUp = createRequireStepUp(options.now);

  // The Worker's route lives in its own context: the only addition is the message/rfc822 parser (and the JSON parser is removed), so no other route can take this body or this limit.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(MAIL_INGEST_CONTENT_TYPE, { parseAs: 'buffer', bodyLimit: MAIL_INGEST_MAX_BYTES }, (_request, body, done) => { done(null, body); });
    const typed = scope.withTypeProvider<TypeBoxTypeProvider>();

    typed.post(
      HUB_INGEST_MAIL_PATH,
      { bodyLimit: MAIL_INGEST_MAX_BYTES, onRequest: options.requireIngest, schema: { response: { 200: MailIngestResponse, 201: MailIngestResponse, ...ERRORS } } },
      async (request, reply) => {
        void reply.header('Cache-Control', 'no-store');
        const service = options.mail();
        if (service === undefined) return transient(reply);

        const given: Record<string, unknown> = {};
        for (const name of Object.values(MAIL_INGEST_HEADERS)) {
          const value = request.headers[name];
          if (value !== undefined) given[name] = value;
        }
        if (!Value.Check(MailIngestHeaders, given)) return saveSphereFail(reply, 400, 'bad-request', 'The mail headers are not valid.', 'invalid');
        const raw = request.body;
        if (!Buffer.isBuffer(raw) || raw.byteLength === 0) return saveSphereFail(reply, 400, 'bad-request', 'The message body is empty.', 'invalid');
        // The integrity check: the Worker counts the bytes it read, and the Hub counts the bytes it received.
        if (Number(given[MAIL_INGEST_HEADERS.rawSize]) !== raw.byteLength) return saveSphereFail(reply, 400, 'bad-request', 'The message size does not match x-dude-raw-size.', 'invalid');

        try {
          const outcome = await service.ingest({
            raw, cfAuth: given[MAIL_INGEST_HEADERS.cfAuth] as MailIngestHeaders['x-dude-cf-auth'], tokenId: request.ingest!.tokenId,
            envelopeTo: typeof given[MAIL_INGEST_HEADERS.envelopeTo] === 'string' ? given[MAIL_INGEST_HEADERS.envelopeTo] as string : undefined,
          });
          if (outcome.result === 'dropped') return reply.code(200).send({ result: 'dropped' as const, reason: outcome.reason, duplicate: false, itemId: null });
          return reply.code(outcome.duplicate ? 200 : 201).send({ result: 'accepted' as const, reason: null, duplicate: outcome.duplicate, itemId: outcome.itemId });
        } catch (error) {
          if (error instanceof MailTransientError) return transient(reply);
          throw error;
        }
      },
    );
  });

  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = options.requireOwner;
  const actorOf = (request: FastifyRequest): { kind: 'owner'; id: string } => ({ kind: 'owner', id: (request.owner as OwnerContext).ownerId });
  const unavailable = (reply: FastifyReply): FastifyReply => saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');

  typed.get(
    HUB_SAVESPHERE_MAIL_ALLOWLIST_PATH,
    { preHandler, schema: { response: { 200: MailAllowlistResponse, ...ERRORS } } },
    async (_request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const service = options.mail();
      return service === undefined ? unavailable(reply) : reply.code(200).send(service.getAllowlist());
    },
  );

  typed.put(
    HUB_SAVESPHERE_MAIL_ALLOWLIST_PATH,
    { preHandler: [preHandler, requireStepUp], schema: { body: MailAllowlistUpdateRequest, response: { 200: MailAllowlistResponse, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const service = options.mail();
      if (service === undefined) return unavailable(reply);
      try { return reply.code(200).send(service.setAllowlist(request.body.entries, actorOf(request))); } catch (error) { return saveSphereRefuse(reply, error); }
    },
  );

  typed.get(
    HUB_SAVESPHERE_MAIL_SETTINGS_PATH,
    { preHandler, schema: { response: { 200: MailSettingsResponse, ...ERRORS } } },
    async (_request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const service = options.mail();
      return service === undefined ? unavailable(reply) : reply.code(200).send(service.getSettings());
    },
  );

  function transient(reply: FastifyReply): FastifyReply {
    return reply.code(503).header('Retry-After', TRANSIENT_RETRY_AFTER_SECONDS).send({ error: { code: 'internal', message: 'The Hub could not take the message right now. Try again later.', reason: 'unavailable' } });
  }
}
