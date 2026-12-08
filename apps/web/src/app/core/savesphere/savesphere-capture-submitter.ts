import { InjectionToken, inject } from '@angular/core';
import { CAPTURE_LIMITS, CAPTURE_OFFLINE_MESSAGE, EMPTY_CAPTURE_MESSAGE, toCaptureEnvelope, type CaptureDraft, type CaptureReceipt, type CaptureSubmitOptions, type CaptureSubmitter } from './savesphere-capture';
import { mapSaveSphereError } from './savesphere-errors';
import { SaveSphereError, type SaveSpherePort } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';

interface FileProgress {
  /** The Hub's session id for this file, once known: a retry continues it instead of sending the bytes again. */
  uploadId: string;
  complete: boolean;
}

export interface PortCaptureSubmitterOptions {
  /** Injectable for specs; defaults to `navigator.onLine`. */
  readonly online?: () => boolean;
}

const browserOnline = (): boolean => typeof navigator === 'undefined' || navigator.onLine !== false;

/**
 * The direct submitter (32-SS3, Milestone 899 part B): files are uploaded one at a time through the port's resumable `uploadFile` (the SS1 `uploadFileResumable`), then the envelope is posted with the
 * draft's own idempotency key. A retry is the same call with the same draft and files: the key is the same, a file whose upload completed is not sent again, a file whose session is open continues
 * it, and a replayed key answers the first receipt (`duplicate: true`), which is still a success. Offline it rejects at once with a fixed sentence: this build has no durable queue (Milestone 900
 * provides one behind the same interface). Rejects only with `SaveSphereError`.
 */
export class PortCaptureSubmitter implements CaptureSubmitter {
  private readonly uploads = new Map<string, Map<number, FileProgress>>();
  private readonly online: () => boolean;

  constructor(private readonly port: Pick<SaveSpherePort, 'uploadFile' | 'capture'>, options: PortCaptureSubmitterOptions = {}) {
    this.online = options.online ?? browserOnline;
  }

  async submit(draft: CaptureDraft, files: readonly File[], options: CaptureSubmitOptions = {}): Promise<CaptureReceipt> {
    if (draft.text === undefined && draft.url === undefined && files.length === 0) throw new SaveSphereError('rejected', EMPTY_CAPTURE_MESSAGE);
    if (files.length > CAPTURE_LIMITS.files) throw new SaveSphereError('rejected', 'At most 50 files can be captured at once.');
    if (!this.online()) throw new SaveSphereError('unreachable', CAPTURE_OFFLINE_MESSAGE);

    const progress = this.uploads.get(draft.idempotencyKey) ?? new Map<number, FileProgress>();
    this.uploads.set(draft.idempotencyKey, progress);
    const uploadIds: string[] = [];
    for (const [index, file] of files.entries()) {
      const known = progress.get(index);
      if (known?.complete === true) {
        uploadIds.push(known.uploadId);
        continue;
      }
      try {
        const uploaded = await this.port.uploadFile(file, {
          ...(known === undefined ? {} : { uploadId: known.uploadId }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          onSession: (uploadId) => progress.set(index, { uploadId, complete: false }),
          onProgress: (p) => options.onProgress?.({ fileIndex: index, fileCount: files.length, receivedBytes: p.receivedBytes, totalBytes: p.totalBytes }),
        });
        progress.set(index, { uploadId: uploaded.uploadId, complete: true });
        uploadIds.push(uploaded.uploadId);
      } catch (error) {
        const mapped = mapSaveSphereError(error);
        // A session the Hub has closed cannot be continued: the next try starts this file over.
        if (mapped.reason === 'upload-abandoned') progress.delete(index);
        throw mapped;
      }
    }
    let receipt: CaptureReceipt;
    try {
      receipt = await this.port.capture(toCaptureEnvelope(draft, uploadIds));
    } catch (error) {
      throw mapSaveSphereError(error);
    }
    this.uploads.delete(draft.idempotencyKey);
    return receipt;
  }
}

/** The submitter surfaces use. Milestone 900 overrides it on the Hub web build with the encrypted durable queue; nothing else changes. */
export const CAPTURE_SUBMITTER = new InjectionToken<CaptureSubmitter>('CAPTURE_SUBMITTER', {
  providedIn: 'root',
  factory: () => new PortCaptureSubmitter(inject(SAVESPHERE)),
});
