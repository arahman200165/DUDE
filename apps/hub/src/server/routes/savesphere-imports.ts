import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import {
  HUB_SAVESPHERE_IMPORTS_GRAPH_PATH, HUB_SAVESPHERE_IMPORTS_PATHS, SaveSphereErrorEnvelope, SaveSphereImportCommitRequest, SaveSphereImportGraphFetchRequest, SaveSphereImportGraphStartRequest, SaveSphereImportReport, SaveSphereImportRun, SaveSphereImportRunParams, SaveSphereImportRunPreview,
  SaveSphereImportRunsResponse, SaveSphereImportSourcesResponse, SaveSphereImportStageRequest,
} from '@dude-devtools/contracts/hub';
import type { HubErrorCode, SaveSphereErrorReason } from '@dude-devtools/contracts/hub';
import type { OwnerContext } from '../../auth/owner-auth.js';
import { createRequireStepUp } from '../../auth/step-up.js';
import { ImportRunError } from '../../savesphere/import/import-run-service.js';
import type { ImportRunErrorCode, ImportRunPrincipal, ImportRunService } from '../../savesphere/import/import-run-service.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail, saveSphereRefuse } from './savesphere-route-support.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSphereImportsRouteOptions {
  /** The owner session resolver (cookie or bearer). It refuses a device token with 403 and anything else with 401. */
  requireOwner: Preparer;
  /** The import run service (`HubSaveSphere.importRuns`), supplied by `run` once `savesphere.db` is open; without it every route answers 409 `unavailable`. */
  imports: () => ImportRunService | undefined;
  now: () => number;
}

const ERRORS = { 400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 404: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope } as const;

/** The closed failure map of the run service onto the Hub's error envelope. */
export const IMPORT_RUN_FAILURES: Record<ImportRunErrorCode, { status: number; code: HubErrorCode; reason: SaveSphereErrorReason }> = {
  'not-found': { status: 404, code: 'not-found', reason: 'not-found' },
  'upload-not-complete': { status: 409, code: 'conflict', reason: 'upload-not-complete' },
  invalid: { status: 400, code: 'bad-request', reason: 'invalid' },
  state: { status: 409, code: 'conflict', reason: 'import-run-state' },
  'stale-plan': { status: 409, code: 'conflict', reason: 'stale-plan' },
  // Milestone 918 (OneNote and Teams through Microsoft Graph): the same reasons as the Teams switch of the Graph connector.
  'teams-not-supported': { status: 400, code: 'bad-request', reason: 'teams-not-supported' },
  'teams-consent-needed': { status: 409, code: 'conflict', reason: 'teams-consent-needed' },
};

/**
 * The SaveSphere import framework's routes (32-SS3, Milestone 912, PD-197, PD-199). Contract: `@dude-devtools/contracts/hub` `savesphere-imports.schema.ts`, which lists every route. Credential: the OWNER on every
 * route (owner cookie plus CSRF, or owner bearer); a device token is 403, an ingest token or anything else 401. Starting a commit also needs a recent step-up. Every response carries `Cache-Control: no-store`.
 * The routes only translate: `ImportRunService` owns every rule, and every message names a closed code, never archive content. A Hub without `savesphere.db` answers 409 `unavailable`.
 */
export function registerSaveSphereImportsRoutes(app: FastifyInstance, options: SaveSphereImportsRouteOptions): void {
  const preHandler = options.requireOwner;
  const requireStepUp = createRequireStepUp(options.now);
  const principalOf = (request: FastifyRequest): ImportRunPrincipal => ({ kind: 'owner', id: (request.owner as OwnerContext).ownerId });
  const unavailable = (reply: FastifyReply): FastifyReply => saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');

  function refuse(reply: FastifyReply, error: unknown): FastifyReply {
    if (error instanceof ImportRunError) {
      const failure = IMPORT_RUN_FAILURES[error.code];
      return saveSphereFail(reply, failure.status, failure.code, error.message, failure.reason);
    }
    return saveSphereRefuse(reply, error);
  }

  const withService = async (reply: FastifyReply, work: (service: ImportRunService) => FastifyReply | Promise<FastifyReply>): Promise<FastifyReply> => {
    void reply.header('Cache-Control', 'no-store');
    const service = options.imports();
    if (service === undefined) return unavailable(reply);
    try { return await work(service); } catch (error) { return refuse(reply, error); }
  };

  // Every answer under the imports carries `no-store`, including a request that fails validation before any handler runs.
  void app.register(async (scope) => {
    scope.addHook('onSend', async (_request, reply, payload) => {
      void reply.header('Cache-Control', 'no-store');
      return payload;
    });
    const typed = scope.withTypeProvider<TypeBoxTypeProvider>();

    typed.get(
      HUB_SAVESPHERE_IMPORTS_PATHS.sources,
      { preHandler, schema: { response: { 200: SaveSphereImportSourcesResponse, ...ERRORS } } },
      async (_request, reply) => withService(reply, (service) => reply.code(200).send({ sources: service.sources() })),
    );

    typed.post(
      HUB_SAVESPHERE_IMPORTS_PATHS.runs,
      { preHandler, schema: { body: SaveSphereImportStageRequest, response: { 202: SaveSphereImportRun, ...ERRORS } } },
      async (request, reply) => withService(reply, (service) => reply.code(202).send(service.stage(request.body, principalOf(request)))),
    );

    // Milestone 918: a run from a linked Microsoft connection (OneNote, the Teams self-chat). `graph` is registered before `/:id` routes so it is never read as an id.
    typed.post(
      HUB_SAVESPHERE_IMPORTS_GRAPH_PATH,
      { preHandler, schema: { body: SaveSphereImportGraphStartRequest, response: { 202: SaveSphereImportRun, ...ERRORS } } },
      async (request, reply) => withService(reply, (service) => reply.code(202).send(service.createGraph(request.body, principalOf(request)))),
    );

    typed.post(
      `${HUB_SAVESPHERE_IMPORTS_PATHS.runs}/:id/fetch`,
      { preHandler, schema: { params: SaveSphereImportRunParams, body: SaveSphereImportGraphFetchRequest, response: { 202: SaveSphereImportRun, ...ERRORS } } },
      async (request, reply) => withService(reply, (service) => reply.code(202).send(service.fetchGraph(request.params.id, request.body, principalOf(request)))),
    );

    typed.get(
      HUB_SAVESPHERE_IMPORTS_PATHS.runs,
      { preHandler, schema: { response: { 200: SaveSphereImportRunsResponse, ...ERRORS } } },
      async (_request, reply) => withService(reply, (service) => reply.code(200).send({ runs: service.list() })),
    );

    typed.get(
      `${HUB_SAVESPHERE_IMPORTS_PATHS.runs}/:id`,
      { preHandler, schema: { params: SaveSphereImportRunParams, response: { 200: SaveSphereImportRun, ...ERRORS } } },
      async (request, reply) => withService(reply, (service) => {
        const run = service.get(request.params.id);
        return run === undefined ? saveSphereFail(reply, 404, 'not-found', 'No import has that id.', 'not-found') : reply.code(200).send(run);
      }),
    );

    typed.get(
      `${HUB_SAVESPHERE_IMPORTS_PATHS.runs}/:id/preview`,
      { preHandler, schema: { params: SaveSphereImportRunParams, response: { 200: SaveSphereImportRunPreview, ...ERRORS } } },
      async (request, reply) => withService(reply, (service) => reply.code(200).send(service.preview(request.params.id))),
    );

    typed.post(
      `${HUB_SAVESPHERE_IMPORTS_PATHS.runs}/:id/commit`,
      { preHandler: [preHandler, requireStepUp], schema: { params: SaveSphereImportRunParams, body: SaveSphereImportCommitRequest, response: { 202: SaveSphereImportRun, ...ERRORS } } },
      async (request, reply) => withService(reply, (service) => reply.code(202).send(service.startCommit(request.params.id, request.body.digest, principalOf(request)))),
    );

    typed.post(
      `${HUB_SAVESPHERE_IMPORTS_PATHS.runs}/:id/cancel`,
      { preHandler, schema: { params: SaveSphereImportRunParams, response: { 200: SaveSphereImportRun, ...ERRORS } } },
      async (request, reply) => withService(reply, (service) => reply.code(200).send(service.cancel(request.params.id, principalOf(request)))),
    );

    typed.get(
      `${HUB_SAVESPHERE_IMPORTS_PATHS.runs}/:id/report`,
      { preHandler, schema: { params: SaveSphereImportRunParams, response: { 200: SaveSphereImportReport, ...ERRORS } } },
      async (request, reply) => withService(reply, (service) => reply.code(200).send(service.report(request.params.id))),
    );
  });
}
