import { pdfAnnotationsDocId } from '@dude-devtools/savesphere/doc-kinds';
import { PDF_BRIDGE_MAX_BYTES } from '@dude-devtools/savesphere/bridge/index';
import { attachmentFailure } from '../item-model';
import type { BlobFileStore } from '../file-store';
import type { MobileReplica } from '../replica';
import { PDF_HOST_SENTENCES } from './errors';

/**
 * What the PDF screen needs before the WebView is mounted (32-SS4, Milestone 979, PD-225): the attachment's blob file (fetched from the Hub within the budget when it is not on the phone,
 * like `openAttachment`), its private path and size for the native range server, and the id of its annotation layer.
 *
 * The blob is served IN PLACE from `savesphere-blobs/<sha256>` in the app's private files directory: no copy is made, so nothing needs deleting when the viewer closes (the PDF screen unmount only detaches the
 * server and destroys the page). The layer is bound to the bytes by the attachment's own `sha256` (`pdfAnnotationsDocId(attachmentId, sha256)`): the page never sees all the bytes, so it cannot hash them.
 */
export interface PdfSourceDeps {
  readonly replica: Pick<MobileReplica, 'getAttachment' | 'touchBlob'>;
  readonly engine: () => { fetchAttachment(attachmentId: string): Promise<unknown> } | null;
  readonly files: Pick<BlobFileStore, 'uriOf'>;
  readonly native: { fileSize(path: string): Promise<number> };
}

export interface PdfSource {
  readonly itemId: string;
  readonly attachmentId: string;
  readonly name: string;
  readonly sha256: string;
  /** The absolute path inside the app's private files directory. */
  readonly path: string;
  readonly length: number;
  /** `pdf-annotations:<attachmentId>:<sha256>`. */
  readonly docId: string;
  /** The attachment was removed (trashed): the PDF can be read, its annotations are off. */
  readonly trashed: boolean;
}

export type PdfSourceResult = { readonly ok: true; readonly source: PdfSource } | { readonly ok: false; readonly message: string };

/** `file:///data/user/0/<app>/files/savesphere-blobs/<sha>` as a path, or null for anything that is not a plain `file:` URI. */
export function privatePathOfUri(uri: string): string | null {
  if (!uri.startsWith('file:///')) return null;
  let path: string;
  try { path = decodeURIComponent(uri.slice('file://'.length)); } catch { return null; }
  if (path.includes('\0') || path.split('/').includes('..')) return null;
  return path;
}

export async function resolvePdfSource(deps: PdfSourceDeps, itemId: string, attachmentId: string): Promise<PdfSourceResult> {
  try {
    const attachment = await deps.replica.getAttachment(attachmentId);
    if (attachment === null || attachment.itemId !== itemId) return { ok: false, message: PDF_HOST_SENTENCES['not-on-device'] };
    if (attachment.mediaType.toLowerCase() !== 'application/pdf') return { ok: false, message: PDF_HOST_SENTENCES['not-a-pdf'] };
    if (attachment.blob !== 'present') {
      const engine = deps.engine();
      if (engine === null) return { ok: false, message: attachmentFailure({ reason: 'not-synced' }) };
      await engine.fetchAttachment(attachmentId);
    }
    const uri = await deps.files.uriOf(attachment.sha256);
    const path = uri === null ? null : privatePathOfUri(uri);
    if (path === null) return { ok: false, message: attachmentFailure({ reason: 'not-synced' }) };
    const length = await deps.native.fileSize(path);
    if (!Number.isInteger(length) || length < 1) return { ok: false, message: PDF_HOST_SENTENCES['not-on-device'] };
    if (length > PDF_BRIDGE_MAX_BYTES) return { ok: false, message: 'This PDF is too large to open in the viewer. It can still be downloaded.' };
    await deps.replica.touchBlob(attachment.sha256);
    return { ok: true, source: { itemId, attachmentId, name: attachment.name, sha256: attachment.sha256, path, length, docId: pdfAnnotationsDocId(attachment.id, attachment.sha256), trashed: attachment.trashedAt !== null } };
  } catch (error) {
    return { ok: false, message: attachmentFailure(error) };
  }
}

/** Whether an attachment can be opened in the viewer: a PDF, not removed. */
export const isViewablePdf = (attachment: { readonly mediaType: string; readonly trashedAt: string | null }): boolean =>
  attachment.mediaType.toLowerCase() === 'application/pdf' && attachment.trashedAt === null;
