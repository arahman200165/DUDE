import { HubApiError } from '@dude-devtools/api-client';
import type { SaveSphereReplica } from './replica.js';
import type { AttachmentRow } from './replica-query.js';
import type { SaveSphereHubPort } from './replica-sync.js';

/** The reason a view could not be served from this device or the Hub (`savesphere.attachments.read` answers `blob-unavailable` with it). */
export class BlobUnavailableError extends Error {
  constructor(readonly reason: 'offline' | 'over-budget' | 'not-on-hub' | 'mismatch' | 'not-synced', message: string) {
    super(message);
  }
}

export const BLOB_PIECE_BYTES = 8 * 1024 * 1024;

/**
 * Fetches one attachment's bytes for a view the owner asked for (an evicted or not-yet-downloaded file), using the same resumable, hash-verified path as the
 * sync driver (a `.part` file, `Range` pieces, size and SHA-256 checked before publish). It fits the budget or it does not run: eviction never makes room for
 * a view (PD-174), the sync run's own planner and `enforceBudget` do that. The caller serializes it against a running sync and against another fetch of the same file.
 */
export async function fetchAttachmentBlob(replica: SaveSphereReplica, hub: SaveSphereHubPort, attachment: AttachmentRow, pieceBytes = BLOB_PIECE_BYTES): Promise<void> {
  const store = replica.blobStore();
  const { sha256, size } = attachment;
  const usage = replica.usage();
  let offset = store.partialSize(sha256);
  if (offset > size) { store.discardPartial(sha256); offset = 0; }
  if (usage.usedBytes + (size - offset) > usage.budgetBytes) {
    throw new BlobUnavailableError('over-budget', 'This file does not fit the storage budget. Raise the budget or free space, then open it again.');
  }
  try {
    while (offset < size) {
      const end = Math.min(size - 1, offset + pieceBytes - 1);
      const piece = await hub.getBlob(sha256, { start: offset, end });
      if (piece.size !== size || piece.start !== offset || piece.bytes.byteLength === 0) {
        store.discardPartial(sha256);
        throw new BlobUnavailableError('mismatch', 'The file on the Hub does not match its record.');
      }
      store.append(sha256, offset, piece.bytes);
      offset += piece.bytes.byteLength;
    }
    try { store.commit(sha256, size); } catch {
      throw new BlobUnavailableError('mismatch', 'The downloaded file did not match its checksum and was discarded.');
    }
  } catch (error) {
    if (error instanceof HubApiError && (error.status === 404 || error.status === 409)) {
      store.discardPartial(sha256);
      throw new BlobUnavailableError('not-on-hub', 'The Hub no longer has this file.');
    }
    throw error;
  }
  replica.markBlobPresent(sha256);
}
