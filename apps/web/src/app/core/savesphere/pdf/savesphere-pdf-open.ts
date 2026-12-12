import type { AttachmentRowModel } from '../savesphere-attachments';

/**
 * Where a PDF opens (32-SS4, Milestone 977, PD-225): PDF `file` items and PDF attachments of notes both open in the viewer at `/savesphere/:itemId/pdf/:attachmentId`. The download link (and the desktop
 * copy's Save) stay beside it. Pure, so the list rows, the detail card and the route agree on what "a PDF" is.
 */
export const isPdfMediaType = (mediaType: string): boolean => /^application\/(?:x-)?pdf$/i.test(mediaType.split(';')[0].trim());

/** The router commands of the viewer page for one attachment. */
export const pdfViewerRoute = (itemId: string, attachmentId: string): string[] => ['/savesphere', itemId, 'pdf', attachmentId];

/**
 * Whether a row can be opened in the viewer now: it is a PDF, it is not removed (a removed file is never loaded just by opening a page), and its bytes are reachable (a Hub link, or a file the desktop
 * copy can open). Vault items are never `file` items, so no vault file reaches this (the vault is a separate store with its own rules).
 */
export const canOpenInPdfViewer = (row: Pick<AttachmentRowModel, 'mediaType' | 'trashed' | 'local' | 'downloadHref'>): boolean =>
  isPdfMediaType(row.mediaType) && !row.trashed && (row.local === null ? row.downloadHref !== null : row.local.canOpen);
