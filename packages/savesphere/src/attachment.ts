/**
 * Attachments (32-SS2, Milestone 868, PD-156, PD-158, PD-167). An attachment is a named, typed reference from an item to a content-addressed
 * blob (the SS1 blob store): a File item holds exactly one, its `original` (the file itself, which never leaves the item), and a note may hold
 * any number of `attachment`s. The bytes are never in the document and never in the metadata feed; only this small record is.
 *
 * An attachment is immutable once created. It can be moved into the trash and restored (PD-167: nothing is deleted except through the
 * previewed purge of Milestone 874); an `original` cannot be trashed on its own, it leaves with its item.
 */
export const ATTACHMENT_ROLES = ['original', 'attachment'] as const;
export type AttachmentRole = (typeof ATTACHMENT_ROLES)[number];

export function isAttachmentRole(value: unknown): value is AttachmentRole {
  return typeof value === 'string' && (ATTACHMENT_ROLES as readonly string[]).includes(value);
}

/** An attachment as the Hub store and the replicas share it. Timestamps are ISO-8601 UTC text. */
export interface AttachmentRecord {
  id: string;
  itemId: string;
  /** Lower-case hex SHA-256 of the bytes; the key of the blob store and of `GET /api/v1/savesphere/blobs/:sha`. */
  sha256: string;
  /** The file name as shown and as offered on download: display data, never a path. */
  name: string;
  /** Lower-case `type/subtype` without parameters. */
  mediaType: string;
  size: number;
  role: AttachmentRole;
  /** When it went to the trash; null while it is live. */
  trashedAt: string | null;
  /** Moves by one on trash and restore (the feed row's revision). */
  revision: number;
  createdAt: string;
}
