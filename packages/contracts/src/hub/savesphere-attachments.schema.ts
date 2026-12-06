import Type, { type Static } from 'typebox';
import { SAVESPHERE_ID_PATTERN } from './savesphere-notes.schema.js';

/**
 * SaveSphere attachments and the blob download (32-SS2, Milestone 868, PD-156, PD-158, PD-167, PD-174). The record routes live next to the items; the
 * bytes come from one route with `Range`. Credential for every route: the OWNER (owner cookie plus CSRF in the browser, owner bearer on desktop); a device
 * token is 403 and an ingest token or anything else 401 until the device variants of Milestone 876 (the Android download uses them). A refusal carries the
 * standard envelope code plus a SaveSphere `reason` (`SaveSphereErrorEnvelope`).
 *
 * - `POST /items/:id/attachments`                              add a file: a completed upload becomes a note's `attachment`, or a File item's `original`
 *                                                                (the default for a `file`; once). Audit `savesphere.attachment-added` (ids and the size only).
 * - `GET  /items/:id/attachments?trashed`                      the item's attachments, oldest first (the trash is hidden unless asked for).
 * - `POST /items/:id/attachments/:attachmentId/trash` `/restore`   soft remove and undo (PD-167: nothing is deleted except by the purge of Milestone 874;
 *                                                                an `original` leaves with its item and cannot be trashed alone). Audit `...-trashed`, `...-restored`.
 * - `GET  /blobs/:sha`                                         the bytes of a blob that an attachment references, `Range` aware.
 *
 * `GET /blobs/:sha` serves nothing the owner did not attach: a hash that no attachment references is 404, whatever the blob store holds. It answers 200 with
 * the whole blob or 206 with one satisfiable byte range (`Range: bytes=a-b`, `a-`, `-n`; several ranges and an unsatisfiable one are 416 with
 * `Content-Range: bytes * /size`), a strong `ETag` (the content hash, so `If-None-Match` is 304), `Accept-Ranges: bytes` and `Cache-Control: private, no-cache`.
 * The Content-Type and disposition follow `saveSphereBlobServing`: only inert media (raster images, audio, video and plain text) is ever served inline or under its own type;
 * everything else is an `application/octet-stream` download, and the response never has a script-capable type, whatever the owner uploaded.
 */
const strEnum = <T extends string>(values: readonly T[]) => Type.Unsafe<T>({ type: 'string', enum: [...values] });
const Id = Type.String({ pattern: SAVESPHERE_ID_PATTERN });
const Instant = Type.String({ minLength: 1, maxLength: 40 });

export const SAVESPHERE_ATTACHMENT_ROLES = ['original', 'attachment'] as const;
export type SaveSphereAttachmentRole = (typeof SAVESPHERE_ATTACHMENT_ROLES)[number];

export const SaveSphereAttachment = Type.Object({
  id: Id,
  itemId: Id,
  /** Lower-case hex SHA-256 of the bytes; the key of `GET /blobs/:sha`. */
  sha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  /** The file name to show and to offer on download. */
  name: Type.String({ minLength: 1, maxLength: 255 }),
  mediaType: Type.String({ minLength: 3, maxLength: 127 }),
  size: Type.Integer({ minimum: 0 }),
  role: strEnum(SAVESPHERE_ATTACHMENT_ROLES),
  trashedAt: Type.Union([Instant, Type.Null()]),
  revision: Type.Integer({ minimum: 1 }),
  createdAt: Instant,
});
export type SaveSphereAttachment = Static<typeof SaveSphereAttachment>;

export const SaveSphereAttachmentCreateRequest = Type.Object(
  {
    uploadId: Id,
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    mediaType: Type.Optional(Type.String({ minLength: 3, maxLength: 200 })),
    /** Default: `original` on a file, `attachment` on a note (the other combination is refused). */
    role: Type.Optional(strEnum(SAVESPHERE_ATTACHMENT_ROLES)),
  },
  { additionalProperties: false },
);
export type SaveSphereAttachmentCreateRequest = Static<typeof SaveSphereAttachmentCreateRequest>;

export const SaveSphereAttachmentListQuery = Type.Object(
  { trashed: Type.Optional(Type.Union([Type.Literal('true'), Type.Literal('false'), Type.Literal('any')])) },
  { additionalProperties: false },
);
export type SaveSphereAttachmentListQuery = Static<typeof SaveSphereAttachmentListQuery>;

export const SaveSphereAttachmentsResponse = Type.Object({ attachments: Type.Array(SaveSphereAttachment) });
export type SaveSphereAttachmentsResponse = Static<typeof SaveSphereAttachmentsResponse>;

export const SaveSphereAttachmentParams = Type.Object({ id: Id, attachmentId: Id });
export type SaveSphereAttachmentParams = Static<typeof SaveSphereAttachmentParams>;

// ---- Blob download ----------------------------------------------------------------------------------------------------------------------------------

export const SaveSphereBlobParams = Type.Object({ sha: Type.String({ pattern: '^[0-9a-f]{64}$' }) });
export type SaveSphereBlobParams = Static<typeof SaveSphereBlobParams>;

export const SAVESPHERE_BLOB_DISPOSITIONS = ['inline', 'attachment'] as const;
export type SaveSphereBlobDisposition = (typeof SAVESPHERE_BLOB_DISPOSITIONS)[number];

/** `disposition=inline` asks to show the blob in the tab; it is honoured only for inert media (`saveSphereBlobServing`). The default is a download. */
export const SaveSphereBlobQuery = Type.Object({ disposition: Type.Optional(strEnum(SAVESPHERE_BLOB_DISPOSITIONS)) }, { additionalProperties: false });
export type SaveSphereBlobQuery = Static<typeof SaveSphereBlobQuery>;

/** The response body documents the bytes; a stream bypasses the serializer. */
export const SaveSphereBlobBytes = Type.Unsafe<Uint8Array>({ type: 'string', description: 'The blob bytes, or the requested range of them' });

/** Blob streams one owner may have open at once; more is 429 with `Retry-After`. */
export const SAVESPHERE_BLOB_MAX_CONCURRENT_STREAMS = 8;

/**
 * Media types that are inert in a browser: they cannot run script or load a sub-resource from the Hub's origin. Only these are served under their own
 * type, and only the ones that are not SVG may be shown inline in a tab (an SVG still works in an `<img>`, whatever the disposition). PDF and HTML are
 * deliberately absent (PDF viewing is 32-SS4; an uploaded page must never run on the Hub's origin).
 */
export const SAVESPHERE_INLINE_MEDIA_TYPES = [
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/mp4', 'audio/aac', 'audio/flac',
  'video/mp4', 'video/webm', 'video/ogg',
  'text/plain',
] as const;
/** Served under its own type but never inline in a tab (it can carry script, so it is a download). */
export const SAVESPHERE_OWN_TYPE_ATTACHMENT_ONLY_MEDIA_TYPES = ['image/svg+xml'] as const;

export interface SaveSphereBlobServing {
  /** The `Content-Type` to send: the stored type for the types above, `application/octet-stream` for everything else. */
  contentType: string;
  disposition: SaveSphereBlobDisposition;
}

/** How a blob of `mediaType` is served when the caller asked for `requested` (`attachment` when it did not ask). Pure; the Hub and every client share it. */
export function saveSphereBlobServing(mediaType: string, requested?: SaveSphereBlobDisposition): SaveSphereBlobServing {
  const type = mediaType.toLowerCase();
  if ((SAVESPHERE_INLINE_MEDIA_TYPES as readonly string[]).includes(type)) {
    return { contentType: type === 'text/plain' ? 'text/plain; charset=utf-8' : type, disposition: requested === 'inline' ? 'inline' : 'attachment' };
  }
  if ((SAVESPHERE_OWN_TYPE_ATTACHMENT_ONLY_MEDIA_TYPES as readonly string[]).includes(type)) return { contentType: type, disposition: 'attachment' };
  return { contentType: 'application/octet-stream', disposition: 'attachment' };
}

/**
 * The `Content-Disposition` for a download or an inline view: the name as an ASCII `filename` (every other character a `_`, quotes and backslashes too, so the
 * header cannot be broken out of) plus the RFC 5987 `filename*` with the real name percent-encoded.
 */
export function saveSphereContentDisposition(disposition: SaveSphereBlobDisposition, name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\%;]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
