import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { HUB_SAVESPHERE_MAIL_WORKER_DEPLOY_PATH, MailWorkerDeployRequest, MailWorkerDeployResponse, SaveSphereErrorEnvelope } from '@dude-devtools/contracts/hub';
import type { OwnerContext } from '../../auth/owner-auth.js';
import { createRequireStepUp } from '../../auth/step-up.js';
import { MailWorkerRequestError } from '../../savesphere/mail/mail-worker-deploy.js';
import type { MailWorkerDeployer } from '../../savesphere/mail/mail-worker-deploy.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail } from './savesphere-route-support.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSphereMailWorkerRouteOptions {
  requireOwner: Preparer;
  /** The deploy (needs the ingest token store, so `savesphere.db`); without it the route answers 409 `unavailable`. */
  deployer: () => MailWorkerDeployer | undefined;
  now: () => number;
}

const ERRORS = { 400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope, 429: SaveSphereErrorEnvelope } as const;

/**
 * `POST /api/v1/savesphere/mail/worker/deploy` (32-SS3, Milestone 906, PD-192). Credential type: the OWNER (cookie or bearer session) plus step-up; a device token or an ingest token is refused.
 * The body carries a short-lived Cloudflare API token that is write-only: it goes to the deployer for this one request and is never stored, logged, audited, queued or echoed (the response is
 * `no-store`, closed words only). Contracts: `@dude-devtools/contracts/hub` `savesphere-mail-worker.schema.ts`. The audit row (`savesphere.mail-worker-deployed`) is written by the deployer.
 */
export function registerSaveSphereMailWorkerRoutes(app: FastifyInstance, options: SaveSphereMailWorkerRouteOptions): void {
  const requireStepUp = createRequireStepUp(options.now);
  app.withTypeProvider<TypeBoxTypeProvider>().post(
    HUB_SAVESPHERE_MAIL_WORKER_DEPLOY_PATH,
    { preHandler: [options.requireOwner, requireStepUp], schema: { body: MailWorkerDeployRequest, response: { 200: MailWorkerDeployResponse, ...ERRORS } } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const deployer = options.deployer();
      if (deployer === undefined) return saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');
      try {
        return reply.code(200).send(await deployer.deploy(request.body, { ownerId: (request.owner as OwnerContext).ownerId }));
      } catch (error) {
        if (error instanceof MailWorkerRequestError) return saveSphereFail(reply, 400, 'bad-request', error.message, 'invalid');
        throw error;
      }
    },
  );
}
