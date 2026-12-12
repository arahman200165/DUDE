import Type, { type Static } from 'typebox';
import { SAVESPHERE_ID_PATTERN, saveSphereAttachmentPath } from './savesphere-notes.schema.js';

/**
 * "Export annotated copy" of a PDF (32-SS4, Milestone 980, PD-227, PD-235, PD-236). The Hub rewrites nothing of the original: the `pdf.export-annotated` worker job builds a NEW PDF from the
 * original bytes and the attachment's annotation layer (Highlight, Underline, StrikeOut, Ink, Text with a popup and FreeText, each with an appearance stream, appended as an incremental update, or burned into
 * the page content with `flatten`), stores it as a new `file` item "<title> (annotated)" in the same notebook, linked to the source with a `derived-from` link, outside the inbox (it is app-created, PD-183).
 * The source item, its attachment and its layer are untouched.
 *
 * - `POST /api/v1/savesphere/items/:id/attachments/:attachmentId/export-annotated`            ask for the copy. Credential: the OWNER (cookie plus CSRF, or owner bearer). Body `{ flatten?: boolean }`.
 *                                                                                            Idempotent on (the layer's content, `flatten`, the source's SHA-256): when that copy already exists
 *                                                                                            (and is not in the trash) the answer is 200 `done` with its item; when the same request is already queued
 *                                                                                            or running the answer is 202 `pending` with the same job; otherwise it queues the job and answers 202
 *                                                                                            `pending`. A changed layer is a different request.
 * - `GET  /api/v1/savesphere/items/:id/attachments/:attachmentId/export-annotated/:jobId`     the state of one request: `pending`, `done` (with the new item) or `failed` (with one closed
 *                                                                                            `errorCode` and a calm `message`). A job the queue has already pruned is 404; ask again.
 *
 * Refusals before a job exists: 404 for an item or attachment that does not exist or is trashed, 400 `vault-type` for a vault item (PD-138: a vault item is never exported through this route), 409
 * `unsupported-type` for an attachment that is not a PDF, 409 `unavailable` when the Hub has no export worker. The job audits `savesphere.pdf-export-annotated` (ids, the flatten flag, counts and the
 * closed code; never a title, a name or a text). Everything the job refuses (an encrypted PDF is refused BEFORE the library is called) is a `failed` state with a code, never a half-written item.
 */
export const saveSpherePdfExportPath = (itemId: string, attachmentId: string): string => `${saveSphereAttachmentPath(itemId, attachmentId)}/export-annotated`;
export const saveSpherePdfExportJobPath = (itemId: string, attachmentId: string, jobId: string): string => `${saveSpherePdfExportPath(itemId, attachmentId)}/${encodeURIComponent(jobId)}`;

/** The closed reasons an export did not produce a copy. `encrypted` is the "remove the password first" refusal; `worker-failed` is a crashed, out-of-memory or protocol-failing worker. */
export const SAVESPHERE_PDF_EXPORT_ERROR_CODES = [
  'encrypted', 'invalid-pdf', 'too-large', 'too-many-pages', 'no-annotations', 'layer-missing', 'flatten-failed', 'worker-failed', 'timeout',
] as const;
export type SaveSpherePdfExportErrorCode = (typeof SAVESPHERE_PDF_EXPORT_ERROR_CODES)[number];

/** The sentence a client shows for each code. Fixed text: the Hub never forwards a library or file message. */
export const SAVESPHERE_PDF_EXPORT_MESSAGES: Readonly<Record<SaveSpherePdfExportErrorCode, string>> = {
  encrypted: 'This PDF is password-protected; remove the password first, then export again.',
  'invalid-pdf': 'This PDF could not be read, so no annotated copy was made.',
  'too-large': 'This PDF is too large to export with its annotations.',
  'too-many-pages': 'This PDF has too many pages to export with its annotations.',
  'no-annotations': 'There is nothing to export: this PDF has no annotations yet.',
  'layer-missing': 'This PDF has no annotation layer yet. Open it in the viewer and annotate it first.',
  'flatten-failed': 'The annotations could not be burned into the pages. Try again without "Flatten".',
  'worker-failed': 'The export did not finish. Try again in a moment.',
  timeout: 'The export took too long and was stopped. Try again without "Flatten", or with fewer annotations.',
};

export const isPdfExportErrorCode = (value: unknown): value is SaveSpherePdfExportErrorCode => typeof value === 'string' && (SAVESPHERE_PDF_EXPORT_ERROR_CODES as readonly string[]).includes(value);

const Id = Type.String({ pattern: SAVESPHERE_ID_PATTERN });
export const SaveSpherePdfExportJobParams = Type.Object({ id: Id, attachmentId: Id, jobId: Id });
export type SaveSpherePdfExportJobParams = Static<typeof SaveSpherePdfExportJobParams>;

export const SaveSpherePdfExportRequest = Type.Object({ flatten: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
export type SaveSpherePdfExportRequest = Static<typeof SaveSpherePdfExportRequest>;

export const SAVESPHERE_PDF_EXPORT_STATES = ['pending', 'done', 'failed'] as const;

export const SaveSpherePdfExportStatus = Type.Object(
  {
    state: Type.Unsafe<(typeof SAVESPHERE_PDF_EXPORT_STATES)[number]>({ type: 'string', enum: [...SAVESPHERE_PDF_EXPORT_STATES] }),
    /** The queue job; null for a `done` answer to a request whose copy already existed. */
    jobId: Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()]),
    flatten: Type.Boolean(),
    /** `done`: the new item and its PDF attachment. */
    itemId: Type.Union([Type.String({ pattern: SAVESPHERE_ID_PATTERN }), Type.Null()]),
    attachmentId: Type.Union([Type.String({ pattern: SAVESPHERE_ID_PATTERN }), Type.Null()]),
    /** `failed`: one closed code and its fixed sentence. */
    errorCode: Type.Union([Type.Unsafe<SaveSpherePdfExportErrorCode>({ type: 'string', enum: [...SAVESPHERE_PDF_EXPORT_ERROR_CODES] }), Type.Null()]),
    message: Type.Union([Type.String({ maxLength: 300 }), Type.Null()]),
    /** `done`: how many annotations were written, and how many pieces of the layer could not be (an annotation on a page the PDF does not have, text outside Latin-1 shown as "?"). */
    written: Type.Integer({ minimum: 0 }),
    skipped: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type SaveSpherePdfExportStatus = Static<typeof SaveSpherePdfExportStatus>;
