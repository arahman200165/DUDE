import { ATTACHMENT_NAME_MAX_LENGTH } from '@dude-devtools/savesphere/limits';
import { IMAGE_FILE_TYPES, IMAGE_HEADER_BYTES, validateImageFile } from '@dude-devtools/savesphere/image-file';

/**
 * "Add image" and "Add file" on the Android note screen (32-SS4, Milestone 972, PD-223). The owner picks one file with the system picker (the Storage Access Framework, no permission, the picker
 * copies it into the app cache), it is checked here, uploaded through the 32-SS3 streaming file transport (`uploadFileResumable` over a native file range: the bytes never enter JavaScript apart
 * from the first 2 MiB of an image, read to check its header), adopted as an attachment of the OPEN note, and for an image an `image` node is inserted at the caret.
 *
 * Pure: the picker, the file head, the upload and the Hub call are ports, so a node spec runs the whole flow over fakes. Failures are fixed sentences; a file name, a path or an error
 * message from the Hub is never shown or logged.
 */
export type NoteAttachKind = 'image' | 'file';

export interface PickedNoteFile {
  /** The app-cache copy the picker made (`file://`). */
  readonly uri: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number | null;
}
export type PickOutcome =
  | { readonly status: 'picked'; readonly file: PickedNoteFile }
  | { readonly status: 'cancelled' }
  | { readonly status: 'unavailable' };

export interface NoteAttachmentBody {
  readonly uploadId: string;
  readonly name: string;
  readonly mediaType: string;
  readonly role: 'attachment';
}

export interface NoteAttachDeps {
  pick(kind: NoteAttachKind): Promise<PickOutcome>;
  /** The first `length` bytes of the picked copy (an image's header). */
  readHead(uri: string, length: number): Promise<Uint8Array>;
  /** Uploads the whole file through the streaming transport and answers the completed upload. */
  upload(file: { readonly uri: string; readonly size: number; readonly name: string; readonly mime: string }): Promise<{ readonly uploadId: string }>;
  /** Adopts the upload as an attachment of the note. */
  addAttachment(itemId: string, body: NoteAttachmentBody): Promise<{ readonly sha256: string; readonly name: string }>;
  /** Removes the picker's cache copy. Best effort. */
  discardCopy(uri: string): Promise<void>;
}

export type NoteAttachOutcome =
  | { readonly ok: true; readonly kind: NoteAttachKind; readonly sha256: string; readonly name: string; readonly alt: string }
  | { readonly ok: false; readonly cancelled: boolean; readonly message: string };

const refused = (message: string): NoteAttachOutcome => ({ ok: false, cancelled: false, message });
export const CANCELLED: NoteAttachOutcome = { ok: false, cancelled: true, message: '' };

export const NOTE_ATTACH_MESSAGES = {
  unavailable: 'The file picker is not available on this device.',
  unreadable: 'That file could not be read.',
  empty: 'That file is empty.',
  notConnected: 'This phone is not connected to a Hub, so it cannot add files yet.',
  refused: 'The Hub did not accept that file from this phone. Add it from the web or the desktop app instead.',
  failed: 'The file could not be added. Try again when the Hub can be reached.',
} as const;

/** The picker's accepted types for each action: the four raster types for an image (SVG is not one: it can carry script), anything for a file. */
export const pickerTypes = (kind: NoteAttachKind): readonly string[] => (kind === 'image' ? IMAGE_FILE_TYPES : ['*/*']);

/** A display name the Hub accepts: no separators, no control characters, at most 255 characters, never empty. */
export function attachmentName(raw: string, fallback: string): string {
  const cleaned = raw.replace(/^.*[\\/]/, '').replace(/[\u0000-\u001f]/g, '_').trim().slice(0, ATTACHMENT_NAME_MAX_LENGTH);
  return cleaned === '' ? fallback : cleaned;
}

/** Whether an error from the upload or the Hub call is the Hub refusing this phone (401/403/404/422-style), not a transient failure. */
function refusedByHub(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && (status === 400 || status === 401 || status === 403 || status === 404 || status === 405 || status === 409 || status === 413 || status === 415 || status === 422);
}
const notEnrolled = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'not-enrolled';

/** What an upload or attach failure means: no Hub is paired (`not-enrolled`), the Hub said no (`refused`, never retried by itself) or it was transient (offline, a timeout: try again later). Shared with the scanner's pending pages (Milestone 981). */
export function classifyAttachError(error: unknown): 'not-enrolled' | 'refused' | 'transient' {
  return notEnrolled(error) ? 'not-enrolled' : refusedByHub(error) ? 'refused' : 'transient';
}

export async function attachToNote(deps: NoteAttachDeps, itemId: string, kind: NoteAttachKind): Promise<NoteAttachOutcome> {
  let picked: PickOutcome;
  try { picked = await deps.pick(kind); } catch { return refused(NOTE_ATTACH_MESSAGES.unavailable); }
  if (picked.status === 'cancelled') return CANCELLED;
  if (picked.status === 'unavailable') return refused(NOTE_ATTACH_MESSAGES.unavailable);
  const file = picked.file;
  try {
    const size = file.size;
    if (size === null || !Number.isSafeInteger(size) || size < 0) return refused(NOTE_ATTACH_MESSAGES.unreadable);
    if (size === 0) return refused(NOTE_ATTACH_MESSAGES.empty);
    let mediaType = file.mime === '' ? 'application/octet-stream' : file.mime;
    let alt = '';
    if (kind === 'image') {
      // The PD-236 limits, from the bytes of the header: the picker's own idea of the type is a hint, and the stored type is the one the bytes have.
      let head: Uint8Array;
      try { head = await deps.readHead(file.uri, Math.min(size, IMAGE_HEADER_BYTES)); } catch { return refused(NOTE_ATTACH_MESSAGES.unreadable); }
      const check = validateImageFile({ name: file.name, size, type: file.mime }, head);
      if (!check.ok) return refused(check.message);
      mediaType = check.header.mediaType;
      alt = check.alt;
    }
    const name = attachmentName(file.name, kind === 'image' ? 'image' : 'file');
    try {
      const upload = await deps.upload({ uri: file.uri, size, name, mime: mediaType });
      const attachment = await deps.addAttachment(itemId, { uploadId: upload.uploadId, name, mediaType, role: 'attachment' });
      return { ok: true, kind, sha256: attachment.sha256, name: attachment.name, alt };
    } catch (error) {
      return refused(notEnrolled(error) ? NOTE_ATTACH_MESSAGES.notConnected : refusedByHub(error) ? NOTE_ATTACH_MESSAGES.refused : NOTE_ATTACH_MESSAGES.failed);
    }
  } finally {
    try { await deps.discardCopy(file.uri); } catch { /* the OS clears the cache anyway */ }
  }
}
