import type { FastifyReply } from 'fastify';
import { SAVESPHERE_BLOB_MAX_CONCURRENT_STREAMS, parseStandbyRange, saveSphereBlobServing, saveSphereContentDisposition } from '@dude/contracts/hub';
import type { HubErrorCode, SaveSphereBlobDisposition, SaveSphereErrorReason } from '@dude/contracts/hub';
import type { BlobStore } from '../../blobs/blob-store.js';
import { getBlobRow } from '../../blobs/registry.js';
import { SaveSphereError } from '../../savesphere/context.js';
import type { SaveSphereErrorCode } from '../../savesphere/context.js';
import { DocError } from '../../savesphere/docs/doc-store.js';
import type { DocErrorCode } from '../../savesphere/docs/doc-store.js';
import type { NotesServices } from '../../savesphere/index.js';

/**
 * What the owner routes (`savesphere.ts`, Milestone 867) and the device replica routes (`savesphere-replica.ts`, Milestone 876) share: the SaveSphere error
 * envelope, the mapping of service and document-store refusals to a status, strict base64, and the blob streaming logic (ETag/304, one `Range`, the per-principal
 * stream limit, the content-type policy), so the two credentials can never serve a blob differently.
 */
export const SAVESPHERE_UNAVAILABLE_MESSAGE = 'SaveSphere storage is not set up on this Hub yet. Run "dude-hub provision" first.';

export const SERVICE_FAILURES: Record<SaveSphereErrorCode, { status: number; code: HubErrorCode }> = {
  invalid: { status: 400, code: 'bad-request' },
  'not-found': { status: 404, code: 'not-found' },
  exists: { status: 409, code: 'conflict' },
  'vault-type': { status: 400, code: 'bad-request' },
  'type-immutable': { status: 409, code: 'conflict' },
  cycle: { status: 409, code: 'conflict' },
  'depth-exceeded': { status: 400, code: 'bad-request' },
  'limit-exceeded': { status: 400, code: 'bad-request' },
  'stale-revision': { status: 409, code: 'conflict' },
  'tag-exists': { status: 409, code: 'conflict' },
  'upload-not-complete': { status: 409, code: 'conflict' },
};

export const DOC_FAILURES: Record<DocErrorCode, { status: number; code: HubErrorCode }> = {
  'not-found': { status: 404, code: 'not-found' },
  'unsupported-type': { status: 409, code: 'conflict' },
  'update-too-large': { status: 413, code: 'payload-too-large' },
  'doc-too-large': { status: 413, code: 'payload-too-large' },
  'batch-too-large': { status: 413, code: 'payload-too-large' },
  'invalid-update': { status: 400, code: 'bad-request' },
};

export const saveSphereFail = (reply: FastifyReply, status: number, code: HubErrorCode, message: string, reason?: SaveSphereErrorReason): FastifyReply =>
  reply.code(status).send({ error: { code, message, ...(reason === undefined ? {} : { reason }) } });

/** Answers a service or document-store refusal with its mapped status and reason; anything else is re-thrown (a 500). */
export function saveSphereRefuse(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof SaveSphereError) {
    const failure = SERVICE_FAILURES[error.code];
    return saveSphereFail(reply, failure.status, failure.code, error.message, error.code);
  }
  if (error instanceof DocError) {
    const failure = DOC_FAILURES[error.code];
    return saveSphereFail(reply, failure.status, failure.code, error.message, error.code);
  }
  throw error;
}

/** The strict base64 of the contract: a pattern match that also round-trips (so a missing pad or a stray bit is refused, not silently decoded). */
export function decodeBase64(text: string): Uint8Array | null {
  if (text.length % 4 !== 0) return null;
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
}

export const encodeBase64 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');

export interface BlobServeInput {
  reply: FastifyReply;
  notes: NotesServices;
  blobs: BlobStore;
  /** The caller the stream limit counts for (the owner id, or `device:<id>`). */
  principal: string;
  sha: string;
  disposition: SaveSphereBlobDisposition | undefined;
  headers: { 'if-none-match'?: string | string[] | undefined; range?: string | string[] | undefined };
}

/** One blob server per route family: it owns its principals' open-stream counts. */
export function createBlobServer(): (input: BlobServeInput) => Promise<FastifyReply> {
  const openStreams = new Map<string, number>();
  return async ({ reply, notes, blobs, principal, sha, disposition, headers }) => {
    // Only a blob an attachment references is served, whatever else the store holds (another upload, a backup staging blob, a purged file's leftovers).
    const attachment = notes.attachments.findByBlob(sha);
    const blob = attachment === undefined ? undefined : getBlobRow(notes.ctx.db, sha);
    if (attachment === undefined || blob === undefined) return saveSphereFail(reply, 404, 'not-found', 'No attached file has that hash.', 'not-found');
    if (blob.state !== 'ok') return saveSphereFail(reply, 409, 'conflict', 'That file is not available right now.', 'blob-unavailable');

    const etag = `"${sha}"`;
    void reply.header('ETag', etag).header('Cache-Control', 'private, no-cache');
    const given = headers['if-none-match'];
    const tags = (Array.isArray(given) ? given.join(',') : given ?? '').split(',').map((tag) => tag.trim().replace(/^W\//, ''));
    // A 304 has no body and no schema; the validators match is exact because the hash IS the content, so a match can never be stale.
    if (tags.includes(etag) || tags.includes('*')) return reply.code(304).send();

    const size = blob.size;
    const header = headers.range;
    const range = parseStandbyRange(Array.isArray(header) ? header.join(',') : header, size);
    if (range === 'unsatisfiable') {
      return reply.code(416).header('Content-Range', `bytes */${size}`).send({ error: { code: 'bad-request', message: 'Only one satisfiable byte range is served.' } });
    }
    const open = openStreams.get(principal) ?? 0;
    if (open >= SAVESPHERE_BLOB_MAX_CONCURRENT_STREAMS) {
      return reply.code(429).header('Retry-After', '1').send({ error: { code: 'rate-limited', message: 'Too many file downloads at once.' } });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    const length = size === 0 ? 0 : end - start + 1;
    // Open the bytes BEFORE any status line: a blob the catalogue knows but the disk lost must be an honest 409, not a truncated 200.
    let stream;
    try {
      stream = size === 0 ? undefined : await blobs.open(sha, range === null ? undefined : { start, end });
    } catch {
      return saveSphereFail(reply, 409, 'conflict', 'That file is not available right now.', 'blob-unavailable');
    }
    openStreams.set(principal, open + 1);
    reply.raw.once('close', () => {
      const left = (openStreams.get(principal) ?? 1) - 1;
      if (left <= 0) openStreams.delete(principal); else openStreams.set(principal, left);
    });
    const serving = saveSphereBlobServing(attachment.mediaType, disposition);
    void reply
      .code(range === null ? 200 : 206)
      .header('Content-Type', serving.contentType)
      .header('Content-Disposition', saveSphereContentDisposition(serving.disposition, attachment.name))
      .header('Accept-Ranges', 'bytes')
      .header('Content-Length', String(length));
    if (range !== null) void reply.header('Content-Range', `bytes ${start}-${end}/${size}`);
    // A stream bypasses the response serializer; the schema documents the bytes.
    return reply.send(stream ?? Buffer.alloc(0));
  };
}
