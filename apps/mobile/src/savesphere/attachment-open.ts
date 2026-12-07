import { attachmentFailure } from './item-model';
import type { MobileReplica } from './replica';
import type { BlobFileStore } from './file-store';

/**
 * View or download one attachment on Android (Milestone 880 A3, 881; PD-174): the bytes are fetched from the Hub on demand within the budget (never evicting for a view), then
 * handed to the system share sheet, which is both "open with" and "save to Files". There is no upload and no picker on Android. The item screen and the editor's
 * `request-attachment` frame share this one path, so both refuse the same things in the same words.
 */
export interface AttachmentOpenDeps {
  readonly replica: Pick<MobileReplica, 'getAttachment' | 'touchBlob'>;
  /** The sync engine while a device session exists, else null (an attachment that is not on the device then cannot be fetched). */
  readonly engine: () => { fetchAttachment(attachmentId: string): Promise<unknown> } | null;
  readonly files: Pick<BlobFileStore, 'uriOf'>;
  readonly share: (uri: string, mediaType: string, name: string) => Promise<void>;
}

export type AttachmentOutcome = { readonly ok: true; readonly uri: string; readonly name: string } | { readonly ok: false; readonly reason: string };

export async function openAttachment(deps: AttachmentOpenDeps, attachmentId: string, options: { readonly itemId?: string } = {}): Promise<AttachmentOutcome> {
  try {
    const attachment = await deps.replica.getAttachment(attachmentId);
    if (attachment === null || (options.itemId !== undefined && attachment.itemId !== options.itemId)) return { ok: false, reason: attachmentFailure({ reason: 'not-synced' }) };
    if (attachment.blob !== 'present') {
      const engine = deps.engine();
      if (engine === null) return { ok: false, reason: attachmentFailure({ reason: 'not-synced' }) };
      await engine.fetchAttachment(attachmentId);
    }
    const uri = await deps.files.uriOf(attachment.sha256);
    if (uri === null) return { ok: false, reason: attachmentFailure({ reason: 'not-synced' }) };
    await deps.replica.touchBlob(attachment.sha256);
    await deps.share(uri, attachment.mediaType, attachment.name);
    return { ok: true, uri, name: attachment.name };
  } catch (error) {
    return { ok: false, reason: attachmentFailure(error) };
  }
}
