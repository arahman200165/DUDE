import type { SaveSphereAttachment } from '@dude/contracts/hub';
import { formatBytes, saveSphereBlobHref } from './savesphere-view-model';

/**
 * The pure half of the attachments UI (Milestone 872, chunk B; PD-156, PD-167): how an attachment row reads, what the owner may do with it, and which of
 * them may be shown in place. The preview policy MIRRORS `saveSphereBlobServing` of `@dude/contracts/hub` (a spec asserts they agree over every inline type and
 * a set of hostile ones), so this eager file need not import the contracts runtime: the Hub is the authority and sends everything else as a download.
 */

/** Only these are inert in a browser; every one may be shown in place. Mirrors `SAVESPHERE_INLINE_MEDIA_TYPES`. */
export const INLINE_MEDIA_TYPES: readonly string[] = [
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/mp4', 'audio/aac', 'audio/flac',
  'video/mp4', 'video/webm', 'video/ogg',
  'text/plain',
];

/** `image` `audio` `video` embed in place; `text` opens in a tab (disposition inline); `svg` and `none` are download-only (an SVG can carry script). */
export type PreviewKind = 'image' | 'audio' | 'video' | 'text' | 'svg' | 'none';

export function previewKindOf(mediaType: string): PreviewKind {
  const type = mediaType.toLowerCase();
  if (type === 'image/svg+xml') return 'svg';
  if (!INLINE_MEDIA_TYPES.includes(type)) return 'none';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  return 'text';
}

/** The same-origin URL that asks the Hub to serve the blob in place (honoured only for the inert types above). Null for a malformed hash. */
export function saveSphereInlineHref(sha256: string): string | null {
  const base = saveSphereBlobHref(sha256);
  return base === null ? null : `${base}?disposition=inline`;
}

export const ORIGINAL_CANNOT_BE_REMOVED = 'A file item’s own file cannot be removed on its own: it goes to the trash with its item.';

export interface AttachmentRowModel {
  readonly id: string;
  readonly name: string;
  readonly mediaType: string;
  readonly sizeLabel: string;
  readonly isOriginal: boolean;
  readonly roleLabel: string;
  readonly trashed: boolean;
  readonly canTrash: boolean;
  readonly canRestore: boolean;
  readonly preview: PreviewKind;
  /** Where to show media in place; null for a trashed file (still downloadable, never loaded just by opening the page) or a download-only type. */
  readonly inlineHref: string | null;
  readonly downloadHref: string | null;
}

export function toAttachmentRow(attachment: SaveSphereAttachment): AttachmentRowModel {
  const trashed = attachment.trashedAt !== null;
  const original = attachment.role === 'original';
  const preview = previewKindOf(attachment.mediaType);
  return {
    id: attachment.id,
    name: attachment.name,
    mediaType: attachment.mediaType,
    sizeLabel: formatBytes(attachment.size),
    isOriginal: original,
    roleLabel: original ? 'Original file' : 'Attachment',
    trashed,
    canTrash: !trashed && !original,
    canRestore: trashed,
    preview,
    inlineHref: !trashed && preview !== 'none' && preview !== 'svg' ? saveSphereInlineHref(attachment.sha256) : null,
    downloadHref: saveSphereBlobHref(attachment.sha256),
  };
}

/** Removed attachments are hidden unless the owner asks for them (the Hub list is read with `trashed: 'any'` once, and this filters it). */
export const visibleAttachments = (attachments: readonly SaveSphereAttachment[], showRemoved: boolean): readonly SaveSphereAttachment[] =>
  showRemoved ? attachments : attachments.filter((attachment) => attachment.trashedAt === null);

export const removedCount = (attachments: readonly SaveSphereAttachment[]): number => attachments.filter((attachment) => attachment.trashedAt !== null).length;

/** The file of a File item: its original attachment (the one that is not trashed, else any). */
export const originalOf = (attachments: readonly SaveSphereAttachment[]): SaveSphereAttachment | null =>
  attachments.find((attachment) => attachment.role === 'original' && attachment.trashedAt === null) ?? attachments.find((attachment) => attachment.role === 'original') ?? null;
