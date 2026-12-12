import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { HUB_SAVESPHERE_PATHS, SaveSphereAttachmentParams, SaveSphereErrorEnvelope, SaveSpherePdfExportJobParams, SaveSpherePdfExportRequest, SaveSpherePdfExportStatus } from '@dude-devtools/contracts/hub';
import type { OwnerContext } from '../../auth/owner-auth.js';
import type { SaveSphereActor } from '../../savesphere/context.js';
import type { PdfExportService } from '../../savesphere/pdf-export/export-service.js';
import { SAVESPHERE_UNAVAILABLE_MESSAGE, saveSphereFail, saveSphereRefuse } from './savesphere-route-support.js';

type Preparer = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

export interface SaveSpherePdfExportRouteOptions {
  requireOwner: Preparer;
  /** The export service (`HubSaveSphere.pdfExport`); without it both routes answer 409 `unavailable`. */
  service: () => PdfExportService | undefined;
}

const ERRORS = { 400: SaveSphereErrorEnvelope, 401: SaveSphereErrorEnvelope, 403: SaveSphereErrorEnvelope, 404: SaveSphereErrorEnvelope, 409: SaveSphereErrorEnvelope } as const;

/**
 * "Export annotated copy" (32-SS4, Milestone 980, PD-227; contracts `savesphere-pdf-export.schema.ts`). OWNER only (cookie plus CSRF, or an owner bearer): a device token is 403 and an ingest token 401. The routes only
 * translate: the service owns the request, the queueing, the state and the audit rows (the job writes `savesphere.pdf-export-annotated`; a request that queues or returns a copy writes nothing of its own, and no
 * credential, title, name or text is ever logged or audited).
 *
 * - `POST /api/v1/savesphere/items/:id/attachments/:attachmentId/export-annotated`            body `{ flatten?: boolean }`; 200 `done` (the copy exists) or 202 `pending` (the job). A vault item is 400
 *                                                                                            `vault-type` (PD-138), an unknown or trashed item or attachment 404, a non-PDF 409 `unsupported-type`.
 * - `GET  /api/v1/savesphere/items/:id/attachments/:attachmentId/export-annotated/:jobId`     the state of one request.
 */
export function registerSaveSpherePdfExportRoutes(app: FastifyInstance, options: SaveSpherePdfExportRouteOptions): void {
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = options.requireOwner;
  const actorOf = (request: FastifyRequest): SaveSphereActor => ({ kind: 'owner', id: (request.owner as OwnerContext).ownerId });

  function run(reply: FastifyReply, work: (service: PdfExportService) => FastifyReply): FastifyReply {
    void reply.header('Cache-Control', 'no-store');
    const service = options.service();
    if (service === undefined) return saveSphereFail(reply, 409, 'conflict', SAVESPHERE_UNAVAILABLE_MESSAGE, 'unavailable');
    try { return work(service); } catch (error) { return saveSphereRefuse(reply, error); }
  }

  typed.post(
    `${HUB_SAVESPHERE_PATHS.items}/:id/attachments/:attachmentId/export-annotated`,
    { preHandler, schema: { params: SaveSphereAttachmentParams, body: SaveSpherePdfExportRequest, response: { 200: SaveSpherePdfExportStatus, 202: SaveSpherePdfExportStatus, ...ERRORS } } },
    async (request, reply) => run(reply, (service) => {
      const status = service.request(request.params.id, request.params.attachmentId, request.body ?? {}, actorOf(request));
      return reply.code(status.state === 'pending' ? 202 : 200).send(status);
    }),
  );

  typed.get(
    `${HUB_SAVESPHERE_PATHS.items}/:id/attachments/:attachmentId/export-annotated/:jobId`,
    { preHandler, schema: { params: SaveSpherePdfExportJobParams, response: { 200: SaveSpherePdfExportStatus, ...ERRORS } } },
    async (request, reply) => run(reply, (service) => reply.code(200).send(service.status(request.params.id, request.params.attachmentId, request.params.jobId))),
  );
}
