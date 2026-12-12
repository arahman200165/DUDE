import Type, { type Static } from 'typebox';
import { SAVESPHERE_ID_PATTERN, saveSphereAttachmentPath } from './savesphere-notes.schema.js';
import { saveSphereReplicaItemAttachmentsPath } from './savesphere-replica.schema.js';
import { SaveSphereDocId } from './savesphere-doc.schema.js';

/**
 * The annotation layer of a PDF attachment (32-SS4, Milestone 976, PD-218, PD-226). A layer is a `pdf-annotations` document (`SaveSphereDocKind`), one per (item, attachment, source SHA-256): it
 * annotates exactly the bytes the attachment holds, so a replaced file is a different, empty layer and the PDF blob is never read for it, rewritten or touched. The layer's `doc_id` is
 * `pdf-annotations:<attachmentId>:<sha256>` and every client derives it offline (`pdfAnnotationsDocId` of `@dude-devtools/savesphere`); what a client needs the Hub for is the REGISTRATION: the Hub
 * refuses a document of this kind that is not registered, so before the first update a client asks once.
 *
 * - `POST /api/v1/savesphere/items/:id/attachments/:attachmentId/annotation-layer`            get or create the layer. Credential: the OWNER (cookie plus CSRF, or owner bearer).
 * - `POST /api/v1/savesphere/replica/items/:id/attachments/:attachmentId/annotation-layer`    the same, for a device (a confirmed replica, as the other replica routes; the item must be one a
 *                                                                                              replica can see, so a vault id answers as an unknown item).
 *
 * No body. Idempotent: the second call answers the same layer with `created: false`. 200 either way (the route is a get-or-create). 404 for an attachment that does not exist, is trashed or
 * belongs to another item; 409 `unsupported-type` for one that is not `application/pdf`. A new layer writes the audit event `savesphere.annotation-layer-created` (item, attachment and document ids
 * only; the actor is the owner or the device), nothing else. The layer's document syncs through the document routes and the socket with `docId` (Milestone 967) and has its own PD-161
 * ceilings; its comments, text boxes and annotation ink are indexed as `annotation` search passages with a page anchor (PD-232).
 */
export const saveSphereAnnotationLayerPath = (itemId: string, attachmentId: string): string => `${saveSphereAttachmentPath(itemId, attachmentId)}/annotation-layer`;
export const saveSphereReplicaAnnotationLayerPath = (itemId: string, attachmentId: string): string => `${saveSphereReplicaItemAttachmentsPath(itemId)}/${encodeURIComponent(attachmentId)}/annotation-layer`;

export const SaveSphereAnnotationLayer = Type.Object({
  itemId: Type.String({ pattern: SAVESPHERE_ID_PATTERN }),
  attachmentId: Type.String({ pattern: SAVESPHERE_ID_PATTERN }),
  /** `pdf-annotations:<attachmentId>:<sourceSha256>`. */
  docId: SaveSphereDocId,
  /** The exact bytes the layer annotates (lower-case hex SHA-256). */
  sourceSha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  /** True when this call registered the layer; false when it already existed. */
  created: Type.Boolean(),
});
export type SaveSphereAnnotationLayer = Static<typeof SaveSphereAnnotationLayer>;
