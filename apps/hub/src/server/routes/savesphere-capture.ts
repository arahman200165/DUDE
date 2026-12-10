import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import {
  HUB_INGEST_CAPTURE_PATH, HUB_SAVESPHERE_CAPTURE_PATH, SAVESPHERE_CAPTURE_BODY_LIMIT, SAVESPHERE_INGEST_CAPTURE_CHANNELS, SAVESPHERE_PUBLIC_CAPTURE_CHANNELS,
  SaveSphereCaptureEnvelope, SaveSphereCaptureResponse, SaveSphereErrorEnvelope,
} from '@dude-devtools/contracts/hub';
import type { CaptureEnvelope } from '@dude-devtools/savesphere';
import type { CaptureService } from '../../savesphere/capture/capture-service.js';
import type { SaveSphereActor } from '../../savesphere/context.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail, saveSphereRefuse } from './savesphere-route-support.js';
import { callerOf } from './savesphere-caller.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSphereCaptureRouteOptions {
  /** The owner session or a device with the SaveSphere category (`createRequireSaveSphereCaller`, surface `capture`). */
  requireCaller: Preparer;
  /** An ingest token holding `ingest:capture` (`createRequireIngest('ingest:capture')`). */
  requireIngest: Preparer;
  /** The one capture service (`HubSaveSphere.capture`), supplied by `run` once `savesphere.db` is open; without it both routes answer 409 `unavailable`. */
  capture: () => CaptureService | undefined;
}

const ERRORS = {
  400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 404: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope, 413: SaveSphereErrorEnvelope,
  429: SaveSphereErrorEnvelope,
} as const;

/**
 * The capture routes (32-SS3, Milestone 895, PD-184, PD-189, PD-199). Contracts: `@dude-devtools/contracts/hub` `savesphere-capture.schema.ts`. Both routes only translate: they resolve who
 * is calling, check the channel and hand the envelope to the ONE `CaptureService`, which owns the idempotency, the dedupe, the item and every audit row.
 *
 * - `POST /api/v1/savesphere/captures`: the owner session (cookie plus CSRF, or an owner bearer) OR a device token whose device has turned the SaveSphere category on (403
 *   `category-disabled` otherwise). The first post of an idempotency key answers 201, a replay of it 200 with `duplicate: true`, both `{ itemId, key, channel, outcome,
 *   duplicate }`; a client treats any 2xx as done. The files named in `files` must be COMPLETED uploads of the same principal (another principal's upload is a 404).
 * - `POST /api/v1/ingest/captures`: an INGEST TOKEN with `ingest:capture` ONLY (the ingest namespace never sees a cookie, an owner bearer or a device token). The capture is
 *   `ingest`-channel, attributed to the token id, and its idempotency memory is the token's own (a key another principal used is a fresh key here).
 *
 * The body limit is 512 KiB (PD-202: 256 KiB of text plus the envelope); every other route keeps 64 KiB. A refusal carries the SaveSphere reason (`invalid`, `limit-exceeded`,
 * `not-found`, `upload-not-complete`); a channel a caller may not claim is 400 `invalid`. Nothing here logs a title, a URL, a text, a key or a credential.
 */
export function registerSaveSphereCaptureRoutes(app: FastifyInstance, options: SaveSphereCaptureRouteOptions): void {
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const publicChannels: readonly string[] = SAVESPHERE_PUBLIC_CAPTURE_CHANNELS;
  const ingestChannels: readonly string[] = SAVESPHERE_INGEST_CAPTURE_CHANNELS;

  function capture(request: FastifyRequest, reply: FastifyReply, channels: readonly string[], who: { actor: SaveSphereActor; principal: { kind: string; id: string }; receiptScope?: string }): FastifyReply {
    void reply.header('Cache-Control', 'no-store');
    const service = options.capture();
    if (service === undefined) return saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');
    const envelope = request.body as CaptureEnvelope;
    // Server-side channels (mail, Gmail, Graph, IMAP) derive a guessable key from `channel:sourceId`: no HTTP caller may claim one, and an ingest token captures as `ingest`.
    if (!channels.includes(envelope.channel)) return saveSphereFail(reply, 400, 'bad-request', 'This credential cannot capture on that channel.', 'invalid');
    try {
      const outcome = service.capture(envelope, who);
      return reply.code(outcome.replay ? 200 : 201).send(outcome.result);
    } catch (error) {
      return saveSphereRefuse(reply, error);
    }
  }

  typed.post(
    HUB_SAVESPHERE_CAPTURE_PATH,
    { preHandler: options.requireCaller, bodyLimit: SAVESPHERE_CAPTURE_BODY_LIMIT, schema: { body: SaveSphereCaptureEnvelope, response: { 200: SaveSphereCaptureResponse, 201: SaveSphereCaptureResponse, ...ERRORS } } },
    async (request, reply) => {
      const caller = callerOf(request);
      return capture(request, reply, publicChannels, { actor: { kind: caller.kind, id: caller.id }, principal: { kind: caller.kind, id: caller.id } });
    },
  );

  typed.post(
    HUB_INGEST_CAPTURE_PATH,
    { preHandler: options.requireIngest, bodyLimit: SAVESPHERE_CAPTURE_BODY_LIMIT, schema: { body: SaveSphereCaptureEnvelope, response: { 200: SaveSphereCaptureResponse, 201: SaveSphereCaptureResponse, ...ERRORS } } },
    async (request, reply) => {
      const tokenId = request.ingest!.tokenId;
      return capture(request, reply, ingestChannels, { actor: { kind: 'system', id: tokenId }, principal: { kind: 'ingest', id: tokenId }, receiptScope: `ingest:${tokenId}` });
    },
  );
}
