import { createHash } from 'node:crypto';
import * as Y from 'yjs';
import { SAVESPHERE_PDF_EXPORT_MESSAGES } from '@dude-devtools/contracts/hub';
import type { SaveSpherePdfExportErrorCode, SaveSpherePdfExportStatus } from '@dude-devtools/contracts/hub';
import { pdfAnnotationsDocId } from '@dude-devtools/savesphere';
import type { BlobStore } from '../../blobs/blob-store.js';
import { PermanentJobError } from '../../queue/job-error.js';
import type { JobResult } from '../../queue/job-kinds.js';
import type { EnqueueInput } from '../../queue/job-queue.js';
import { SaveSphereError, auditEvent, commit, iso } from '../context.js';
import type { SaveSphereActor, SaveSphereContext } from '../context.js';
import type { AttachmentsService } from '../attachments-service.js';
import { DocError, docRefOf } from '../docs/doc-store.js';
import type { DocStore } from '../docs/doc-store.js';
import type { ItemsService } from '../items-service.js';
import { insertSystemLink } from '../links-service.js';
import { EXPORT_OUTPUT_MAX_BYTES } from './export-runner.js';
import type { PdfExporter } from './export-runner.js';
import { buildExportPlan } from './export-plan.js';

/**
 * "Export annotated copy" of a PDF (32-SS4, Milestone 980, PD-227, PD-229, PD-235, PD-236): the job `pdf.export-annotated`, the owner's request and the state of a request.
 *
 * **The request** (`request`): the owner asks for ONE copy of ONE PDF attachment, `flatten` or not. A vault item is refused (PD-138); a trashed or unknown item or attachment is `not-found`; an attachment that
 * is not a PDF is `unsupported-type`. The request is IDEMPOTENT on (the source attachment's bytes, the annotation layer's content, `flatten`): the key is the hash of those, so a layer that changed is a new
 * request and the same layer asked twice is the same copy. When that copy already exists (and is not in the trash) the answer is `done` with its item and no job is queued; the queue's own idempotency key makes a request
 * that is already queued or running return the SAME job. Nothing starts by itself: no capture, sweep or sync queues an export.
 *
 * **The job** (`run`) runs in the Hub (it needs the database, the blob store and the document store) and hands the original and the plan to a child process of the worker pool (`export-runner.ts`, `export-worker.ts`):
 * the layer is read through the Milestone 976 model into a JSON plan, the original is copied out of the store (and hashed before and after: it is never rewritten), the child writes the copy, and the result is
 * stored as a new blob and a new `file` item "<title> (annotated)" in the same notebooks as the source, linked to it with a `derived-from` link, OUTSIDE the inbox (it is app-created, PD-183), with the
 * provenance (the source, the layer hash, `flatten`, the counts) in `source_meta.annotatedCopy`. The source item, its attachment, its layer and its blob are untouched. The attachment service's `onOriginalStored` hook then queues
 * the usual text extraction for the new file.
 *
 * **Outcomes are values.** A refusal (an encrypted file, a hostile one, no annotations, no layer, too large, too many pages, a timeout) is a successful job whose result carries `state: 'failed'` and one closed code
 * (`SAVESPHERE_PDF_EXPORT_ERROR_CODES`), never a message, a name or a text; only a crashed worker is retried (twice), and its last attempt is a `worker-failed` result. Audit: `savesphere.pdf-export-annotated`, success or
 * failure, identifiers, the flatten flag, counts and the code only.
 */
export const PDF_EXPORT_KIND = 'pdf.export-annotated';
export const PDF_EXPORT_MAX_ATTEMPTS = 2;
/** One attempt: waiting behind another export, the copy, the 120 s child and the database work. */
export const PDF_EXPORT_TIMEOUT_MS = 10 * 60_000;
export const PDF_EXPORT_MEDIA_TYPE = 'application/pdf';

export interface PdfExportDeps {
  docs: Pick<DocStore, 'getState'>;
  blobs: Pick<BlobStore, 'put' | 'open'>;
  items: Pick<ItemsService, 'get' | 'createCaptured'>;
  attachments: Pick<AttachmentsService, 'addStoredBlob' | 'get'>;
  /** The durable queue's `enqueue`. Without it a request answers `unavailable`. */
  enqueue?: (input: EnqueueInput) => { id: string; created: boolean };
  /** The child-process exporter (`createPdfExporter`). Without it the job fails as `worker-failed`. */
  export?: PdfExporter;
}

export interface PdfExportService {
  /** The owner's request: the existing copy (`done`), the queued or running job (`pending`), or a newly queued job. */
  request(itemId: string, attachmentId: string, input: { flatten?: boolean }, actor: SaveSphereActor): SaveSpherePdfExportStatus;
  /** The state of one request, from the queue's own row. `not-found` for an unknown job, one of another kind, or one that names another attachment. */
  status(itemId: string, attachmentId: string, jobId: string): SaveSpherePdfExportStatus;
  /** One run of the `pdf.export-annotated` job. `attempt` is 1-based; `jobId` names the audit row. */
  run(payload: unknown, attempt: number, signal?: AbortSignal, jobId?: string): Promise<JobResult>;
}

interface AttachmentRow {
  id: string;
  item_id: string;
  blob_sha256: string;
  name: string;
  media_type: string;
  size: number;
  trashed_at: string | null;
}

interface JobRow {
  kind: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'dead';
  payload_json: string;
  result_json: string | null;
}

const sha256Hex = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const TITLE_SUFFIX = ' (annotated)';

/** The identity of one copy: the attachment, its exact bytes, the layer's content and the flatten flag. */
export const exportKeyOf = (attachmentId: string, sourceSha256: string, layerHash: string, flatten: boolean): string => sha256Hex(`${attachmentId}\n${sourceSha256}\n${layerHash}\n${flatten ? 'flatten' : 'annotate'}`);

const stemOf = (name: string): string => name.replace(/\.pdf$/i, '').trim();

export function createPdfExportService(ctx: SaveSphereContext, deps: PdfExportDeps): PdfExportService {
  const { db } = ctx;

  const pending = (jobId: string, flatten: boolean): SaveSpherePdfExportStatus => ({ state: 'pending', jobId, flatten, itemId: null, attachmentId: null, errorCode: null, message: null, written: 0, skipped: 0 });
  const done = (jobId: string | null, flatten: boolean, itemId: string, attachmentId: string | null, written: number, skipped: number): SaveSpherePdfExportStatus =>
    ({ state: 'done', jobId, flatten, itemId, attachmentId, errorCode: null, message: null, written, skipped });
  const failed = (jobId: string | null, flatten: boolean, code: SaveSpherePdfExportErrorCode): SaveSpherePdfExportStatus =>
    ({ state: 'failed', jobId, flatten, itemId: null, attachmentId: null, errorCode: code, message: SAVESPHERE_PDF_EXPORT_MESSAGES[code], written: 0, skipped: 0 });

  /** The live source: not a vault item, a live item, a live PDF attachment of it. */
  function requireSource(itemId: string, attachmentId: string): { attachment: AttachmentRow; title: string; type: string; collectionIds: string[] } {
    if (db.prepare('SELECT 1 AS x FROM vault_items WHERE id = ?').get(itemId) !== undefined) throw new SaveSphereError('vault-type', 'A vault item cannot be exported as an annotated copy.');
    const item = deps.items.get(itemId);
    if (item === undefined || item.trashedAt !== null) throw new SaveSphereError('not-found', 'That item does not exist.');
    const attachment = db.prepare('SELECT id, item_id, blob_sha256, name, media_type, size, trashed_at FROM attachments WHERE id = ?').get(attachmentId) as AttachmentRow | undefined;
    if (attachment === undefined || attachment.item_id !== itemId || attachment.trashed_at !== null) throw new SaveSphereError('not-found', 'That attachment does not exist.');
    if (attachment.media_type !== PDF_EXPORT_MEDIA_TYPE) throw new DocError('unsupported-type', 'Only a PDF has an annotated copy.');
    return { attachment, title: item.title, type: item.type, collectionIds: [...item.collectionIds] };
  }

  /** The layer's merged state and its content hash, or undefined when the attachment has no layer yet. */
  function layerOf(itemId: string, attachment: AttachmentRow): { docId: string; state: Uint8Array; hash: string } | undefined {
    const docId = pdfAnnotationsDocId(attachment.id, attachment.blob_sha256);
    if (db.prepare('SELECT 1 AS x FROM pdf_annotation_layers WHERE doc_id = ? AND item_id = ?').get(docId, itemId) === undefined) return undefined;
    try {
      const view = deps.docs.getState(docRefOf(itemId, docId));
      return { docId, state: view.state, hash: sha256Hex(view.state).slice(0, 32) };
    } catch (error) {
      if (error instanceof DocError && error.code === 'not-found') return undefined;
      throw error;
    }
  }

  /** The live copy a key names: the item that is `derived-from` the source and carries the key in its provenance. */
  function existingCopy(sourceItemId: string, key: string): { itemId: string; attachmentId: string | null; written: number; skipped: number } | undefined {
    const row = db.prepare(
      `SELECT i.id AS item_id, json_extract(i.source_meta, '$.annotatedCopy.written') AS written, json_extract(i.source_meta, '$.annotatedCopy.skipped') AS skipped,
              (SELECT a.id FROM attachments a WHERE a.item_id = i.id AND a.role = 'original' AND a.trashed_at IS NULL LIMIT 1) AS attachment_id
       FROM links l JOIN items i ON i.id = l.from_item_id
       WHERE l.to_item_id = ? AND l.kind = 'derived-from' AND i.trashed_at IS NULL AND json_extract(i.source_meta, '$.annotatedCopy.key') = ? LIMIT 1`,
    ).get(sourceItemId, key) as { item_id: string; written: number | null; skipped: number | null; attachment_id: string | null } | undefined;
    return row === undefined ? undefined : { itemId: row.item_id, attachmentId: row.attachment_id, written: Number(row.written ?? 0), skipped: Number(row.skipped ?? 0) };
  }

  function request(itemId: string, attachmentId: string, input: { flatten?: boolean }, actor: SaveSphereActor): SaveSpherePdfExportStatus {
    if (deps.enqueue === undefined) throw new SaveSphereError('invalid', 'Exporting is not set up on this Hub.');
    const flatten = input.flatten === true;
    const { attachment } = requireSource(itemId, attachmentId);
    const layer = layerOf(itemId, attachment);
    const key = exportKeyOf(attachment.id, attachment.blob_sha256, layer?.hash ?? 'none', flatten);
    const copy = layer === undefined ? undefined : existingCopy(itemId, key);
    if (copy !== undefined) return done(null, flatten, copy.itemId, copy.attachmentId, copy.written, copy.skipped);
    const job = deps.enqueue({
      kind: PDF_EXPORT_KIND,
      payload: { itemId, attachmentId, flatten, actor: { kind: actor.kind, ...(actor.id === undefined ? {} : { id: actor.id }) } },
      idempotencyKey: `${PDF_EXPORT_KIND}:${key}`,
      priority: 0,
      maxAttempts: PDF_EXPORT_MAX_ATTEMPTS,
    });
    return pending(job.id, flatten);
  }

  function status(itemId: string, attachmentId: string, jobId: string): SaveSpherePdfExportStatus {
    const row = db.prepare('SELECT kind, state, payload_json, result_json FROM jobs WHERE id = ?').get(jobId) as JobRow | undefined;
    const missing = (): SaveSphereError => new SaveSphereError('not-found', 'That export does not exist.');
    if (row === undefined || row.kind !== PDF_EXPORT_KIND) throw missing();
    let payload: { itemId?: unknown; attachmentId?: unknown; flatten?: unknown } = {};
    try { payload = JSON.parse(row.payload_json) as typeof payload; } catch { throw missing(); }
    if (payload.itemId !== itemId || payload.attachmentId !== attachmentId) throw missing();
    const flatten = payload.flatten === true;
    if (row.state === 'queued' || row.state === 'running') return pending(jobId, flatten);
    if (row.state !== 'succeeded' || row.result_json === null) return failed(jobId, flatten, 'worker-failed');
    try {
      const data = (JSON.parse(row.result_json) as { data?: Record<string, unknown> }).data ?? {};
      if (data['state'] === 'done' && typeof data['itemId'] === 'string') {
        return done(jobId, flatten, data['itemId'], typeof data['attachmentId'] === 'string' ? data['attachmentId'] : null, Number(data['written'] ?? 0), Number(data['skipped'] ?? 0));
      }
      const code = data['code'];
      return failed(jobId, flatten, typeof code === 'string' && code in SAVESPHERE_PDF_EXPORT_MESSAGES ? (code as SaveSpherePdfExportErrorCode) : 'worker-failed');
    } catch {
      return failed(jobId, flatten, 'worker-failed');
    }
  }

  const result = (state: 'done' | 'failed' | 'gone', summary: string, data: Record<string, unknown> = {}): JobResult => ({ summary, data: { state, ...data } });

  async function run(payload: unknown, attempt: number, signal?: AbortSignal, jobId?: string): Promise<JobResult> {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new PermanentJobError('The job payload must be an object.');
    const p = payload as { itemId?: unknown; attachmentId?: unknown; flatten?: unknown; actor?: { kind?: unknown; id?: unknown } };
    if (typeof p.itemId !== 'string' || p.itemId.length === 0 || p.itemId.length > 64 || typeof p.attachmentId !== 'string' || p.attachmentId.length === 0 || p.attachmentId.length > 64) {
      throw new PermanentJobError('The job payload must name an item and an attachment.');
    }
    const itemId = p.itemId;
    const attachmentId = p.attachmentId;
    const flatten = p.flatten === true;
    const actor: SaveSphereActor = p.actor?.kind === 'owner' || p.actor?.kind === 'device'
      ? { kind: p.actor.kind, ...(typeof p.actor.id === 'string' ? { id: p.actor.id.slice(0, 64) } : {}) }
      : { kind: 'system' };

    const audit = (outcome: 'success' | 'failure', detail: Record<string, string | number | boolean>, dedupeKey: string): void => {
      commit(ctx, () => auditEvent(ctx, { event: 'savesphere.pdf-export-annotated', outcome, actor, at: ctx.now(), dedupeKey, detail: { itemId, attachmentId, flatten, ...detail } }));
    };
    const refuse = (code: SaveSpherePdfExportErrorCode, extra: Record<string, unknown> = {}): JobResult => {
      audit('failure', { failure: code }, `pdf-export:failed:${jobId ?? `${attachmentId}:${ctx.now()}`}`);
      return result('failed', `The annotated copy was not made (${code}).`, { code, ...extra });
    };

    let source: ReturnType<typeof requireSource>;
    try {
      source = requireSource(itemId, attachmentId);
    } catch (error) {
      if (error instanceof SaveSphereError || error instanceof DocError) return result('gone', 'The PDF is gone; nothing to export.');
      throw error;
    }
    const { attachment } = source;
    const layer = layerOf(itemId, attachment);
    if (layer === undefined) return refuse('layer-missing');
    const key = exportKeyOf(attachment.id, attachment.blob_sha256, layer.hash, flatten);
    const existing = existingCopy(itemId, key);
    if (existing !== undefined) return result('done', 'The annotated copy already exists.', { itemId: existing.itemId, attachmentId: existing.attachmentId, written: existing.written, skipped: existing.skipped, unchanged: true });

    const ydoc = new Y.Doc();
    let plan: ReturnType<typeof buildExportPlan>;
    try {
      Y.applyUpdate(ydoc, layer.state);
      plan = buildExportPlan(ydoc);
    } finally {
      ydoc.destroy();
    }
    if (plan.annotations === 0) return refuse('no-annotations');
    if (deps.export === undefined) return refuse('worker-failed');
    if (signal?.aborted === true) throw new Error('The job was interrupted; it will be retried.');

    const sourceSha = attachment.blob_sha256;
    const outcome = await deps.export({ open: (range) => deps.blobs.open(sourceSha, range), size: Number(attachment.size), sha256: sourceSha, plan, flatten, ...(signal === undefined ? {} : { signal }) });
    if (!outcome.ok) {
      if (outcome.retryable && attempt < PDF_EXPORT_MAX_ATTEMPTS) throw new Error(`The export could not be run (${outcome.code}); it will be retried.`);
      return refuse(outcome.code);
    }

    const stored = await deps.blobs.put(outcome.bytes, { maxBytes: EXPORT_OUTPUT_MAX_BYTES });
    const written = outcome.written;
    const skipped = plan.skipped + outcome.warnings;
    const created = commit(ctx, (): { itemId: string; attachmentId: string } | undefined => {
      // The source may have changed while the copy was made: a trashed item, a replaced file or a layer that moved is a different request, and nothing is stored for this one.
      const now = db.prepare('SELECT a.blob_sha256 AS sha, a.trashed_at AS attachment_trashed, i.trashed_at AS item_trashed FROM attachments a JOIN items i ON i.id = a.item_id WHERE a.id = ? AND a.item_id = ?')
        .get(attachmentId, itemId) as { sha: string; attachment_trashed: string | null; item_trashed: string | null } | undefined;
      if (now === undefined || now.sha !== sourceSha || now.attachment_trashed !== null || now.item_trashed !== null) return undefined;
      const raced = existingCopy(itemId, key);
      if (raced !== undefined) return raced.attachmentId === null ? undefined : { itemId: raced.itemId, attachmentId: raced.attachmentId };
      const at = ctx.now();
      const base = source.type === 'file' && source.title.trim().length > 0 ? source.title.trim() : stemOf(attachment.name) || 'PDF';
      const title = `${base.slice(0, 300 - TITLE_SUFFIX.length)}${TITLE_SUFFIX}`;
      const item = deps.items.createCaptured({
        type: 'file', title, collectionIds: source.collectionIds,
        sourceMeta: {
          annotatedCopy: { kind: 'pdf-annotated-copy', key, sourceItemId: itemId, sourceAttachmentId: attachmentId, sourceSha256: sourceSha, layerHash: layer.hash, flatten, written, skipped, exportedAt: iso(at) },
        },
      }, actor);
      const name = `${(stemOf(attachment.name) || 'document').slice(0, 200)}${TITLE_SUFFIX}.pdf`;
      const record = deps.attachments.addStoredBlob(item.id, { sha256: stored.sha256, size: stored.size, created: stored.created, name, mediaType: PDF_EXPORT_MEDIA_TYPE, role: 'original' }, actor);
      insertSystemLink(ctx, { kind: 'derived-from', fromItemId: item.id, toItemId: itemId }, at, null);
      auditEvent(ctx, {
        event: 'savesphere.pdf-export-annotated', actor, at, dedupeKey: `pdf-export:${item.id}`,
        detail: { itemId, attachmentId, flatten, copyItemId: item.id, written, skipped, pages: outcome.pages, size: stored.size },
      });
      return { itemId: item.id, attachmentId: record.id };
    });
    if (created === undefined) return result('gone', 'The PDF changed while the copy was made; nothing was stored. Ask again.');
    return result('done', 'The annotated copy was saved.', { itemId: created.itemId, attachmentId: created.attachmentId, written, skipped, size: stored.size });
  }

  return { request, status, run };
}
