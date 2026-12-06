import { formatBytes } from './savesphere-view-model';

/**
 * The upload state machine of SaveSphere attachments and File items (Milestone 872, chunk B), pure and specified. The transfer itself is the SS1 resumable
 * flow (`SaveSpherePort.uploadFile`: chunked, hashed, missing chunks only, retried with backoff); this file only decides what each job may do next and what
 * it says about itself, so the screen (progress bar, buttons, live region) never has to guess.
 *
 *   uploading -> attaching -> done          the whole path
 *   uploading | attaching -> failed         `resumable` when the Hub's session is known and the failure was the network: Retry continues it
 *   uploading -> cancelled                  Cancel (not while attaching: that request is already on its way)
 *   failed | cancelled -> uploading         Retry: resumes a resumable session, otherwise starts over
 */

/** Mirrors `UPLOAD_MAX_DECLARED_SIZE` (1 TiB, a sanity ceiling not a policy cap: the Hub's free-disk guard is the real limit; a spec compares them). */
export const UPLOAD_MAX_SIZE = 2 ** 40;

export type UploadPurpose = { readonly kind: 'attachment'; readonly itemId: string } | { readonly kind: 'file-item' };
export type UploadPhase = 'uploading' | 'attaching' | 'done' | 'failed' | 'cancelled';

export interface UploadJob {
  readonly key: string;
  readonly purpose: UploadPurpose;
  readonly fileName: string;
  readonly size: number;
  readonly phase: UploadPhase;
  readonly receivedBytes: number;
  /** The Hub's session, once known: what a retry resumes. */
  readonly uploadId: string | null;
  readonly error: string | null;
  /** A failed job whose session survives (the network dropped); Retry sends only what is missing. */
  readonly resumable: boolean;
  /** The File item a finished `file-item` job created. */
  readonly resultItemId: string | null;
}

export type UploadEvent =
  | { readonly type: 'session'; readonly uploadId: string }
  | { readonly type: 'progress'; readonly receivedBytes: number }
  | { readonly type: 'uploaded' }
  | { readonly type: 'done'; readonly itemId?: string }
  | { readonly type: 'failed'; readonly message: string; readonly resumable: boolean }
  | { readonly type: 'cancel' }
  | { readonly type: 'retry' };

export const createUploadJob = (key: string, purpose: UploadPurpose, file: { readonly name: string; readonly size: number }): UploadJob => ({
  key, purpose, fileName: file.name === '' ? 'Unnamed file' : file.name, size: file.size, phase: 'uploading', receivedBytes: 0, uploadId: null, error: null, resumable: false, resultItemId: null,
});

export function reduceUpload(job: UploadJob, event: UploadEvent): UploadJob {
  switch (event.type) {
    case 'session':
      return job.phase === 'uploading' ? { ...job, uploadId: event.uploadId } : job;
    case 'progress':
      // Never backwards (a resumed session reports what already arrived first, and a late event of a retry must not shrink the bar), never past the file.
      return job.phase === 'uploading' ? { ...job, receivedBytes: Math.min(job.size, Math.max(job.receivedBytes, Math.floor(event.receivedBytes))) } : job;
    case 'uploaded':
      return job.phase === 'uploading' ? { ...job, phase: 'attaching', receivedBytes: job.size } : job;
    case 'done':
      return job.phase === 'attaching' || job.phase === 'uploading' ? { ...job, phase: 'done', receivedBytes: job.size, error: null, resumable: false, resultItemId: event.itemId ?? null } : job;
    case 'failed':
      return job.phase === 'uploading' || job.phase === 'attaching' ? { ...job, phase: 'failed', error: event.message, resumable: event.resumable && job.uploadId !== null } : job;
    case 'cancel':
      return job.phase === 'uploading' ? { ...job, phase: 'cancelled', error: null, resumable: false } : job;
    case 'retry': {
      if (job.phase !== 'failed' && job.phase !== 'cancelled') return job;
      // A cancelled session was abandoned on the Hub, and a non-resumable failure means the session is gone or refused: both start over.
      const keep = job.phase === 'failed' && job.resumable;
      return { ...job, phase: 'uploading', error: null, resumable: false, uploadId: keep ? job.uploadId : null, receivedBytes: keep ? job.receivedBytes : 0 };
    }
  }
}

export const isUploadActive = (job: UploadJob): boolean => job.phase === 'uploading' || job.phase === 'attaching';
export const canCancelUpload = (job: UploadJob): boolean => job.phase === 'uploading';
export const canRetryUpload = (job: UploadJob): boolean => job.phase === 'failed' || job.phase === 'cancelled';
export const canDismissUpload = (job: UploadJob): boolean => !isUploadActive(job);

/** 0 to 100, whole numbers; attaching and done read 100. */
export function uploadPercent(job: UploadJob): number {
  if (job.phase === 'attaching' || job.phase === 'done') return 100;
  return job.size <= 0 ? 0 : Math.min(100, Math.floor((job.receivedBytes / job.size) * 100));
}

/** One sentence of state for the row, the progress bar's accessible name and the polite live region. */
export function describeUpload(job: UploadJob): string {
  switch (job.phase) {
    case 'uploading': return `Uploading ${job.fileName}, ${uploadPercent(job)}% of ${formatBytes(job.size)}`;
    case 'attaching': return job.purpose.kind === 'file-item' ? `Creating the file item for ${job.fileName}` : `Adding ${job.fileName}`;
    case 'done': return job.purpose.kind === 'file-item' ? `Created a file item for ${job.fileName}` : `Added ${job.fileName}`;
    case 'cancelled': return `Cancelled the upload of ${job.fileName}`;
    case 'failed': return `Could not add ${job.fileName}${job.resumable ? '. The upload can be resumed' : ''}${job.error === null ? '' : `. ${job.error}`}`;
  }
}

/** A sentence for a file the Hub would refuse before a byte is sent, or null. Only limits the SS1 upload contract states are checked, none invented. */
export function validateUploadFile(file: { readonly name: string; readonly size: number }): string | null {
  const name = file.name === '' ? 'That file' : file.name;
  if (file.size <= 0) return `${name} is empty, and the Hub does not store empty files.`;
  if (file.size > UPLOAD_MAX_SIZE) return `${name} is larger than 1 TiB, the most the Hub accepts for one file.`;
  return null;
}
