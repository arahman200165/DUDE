import { Injectable, InjectionToken, inject } from '@angular/core';
import { ATTACHMENT_OPEN_MAX_BYTES, type AttachmentRowModel } from '../savesphere-attachments';
import { SaveSphereError } from '../savesphere.port';
import { SAVESPHERE } from '../savesphere.token';

/** Why the bytes of a PDF could not be had: a closed set with fixed sentences (the Hub's own text is never shown). */
export type PdfBytesFailure = 'too-large' | 'unavailable' | 'not-found' | 'denied' | 'network' | 'cancelled';

export const PDF_BYTES_MESSAGES: Readonly<Record<PdfBytesFailure, string>> = {
  'too-large': 'This PDF is larger than DUDE-DevTools opens in memory (256 MiB). It can still be downloaded.',
  unavailable: 'The file is not available here. It can still be downloaded where it is offered.',
  'not-found': 'The Hub has no file with this identity any more. It may have been removed.',
  denied: 'The Hub did not allow reading this file. Sign in again, then retry.',
  network: 'The file could not be read from the Hub. Check your connection, then retry.',
  cancelled: 'Reading the file was cancelled.',
};

/** Read through a function so a check made before an await is not narrowed away by the compiler. */
const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

export class PdfBytesError extends Error {
  constructor(readonly reason: PdfBytesFailure, message?: string) {
    super(message ?? PDF_BYTES_MESSAGES[reason]);
    this.name = 'PdfBytesError';
  }
}

export interface PdfBytesProgress {
  readonly loaded: number;
  /** Null when the response did not say how long it is. */
  readonly total: number | null;
}

/** The page's `fetch`, as a test seam. */
export const PDF_FETCH = new InjectionToken<typeof fetch>('DUDE-DevTools SaveSphere PDF fetch', {
  providedIn: 'root',
  factory: () => (input, init) => globalThis.fetch(input, init),
});

/**
 * Reads one blob as bytes through an authenticated same-origin request (the owner's cookie rides along, exactly as the download link and an `<img>` do), never by navigating to it: the Hub keeps
 * serving a blob as `application/octet-stream` with `attachment` for direct navigation (32-SS2), and the viewer wants data, not a page. The response is read as a stream so progress is real and
 * a file over `maxBytes` stops at the ceiling instead of filling memory; `signal` cancels the request and the read.
 */
export async function readBlobBytes(
  url: string,
  options: { signal?: AbortSignal; onProgress?: (progress: PdfBytesProgress) => void; maxBytes?: number; fetcher?: typeof fetch } = {},
): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? ATTACHMENT_OPEN_MAX_BYTES;
  const fetcher = options.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const signal = options.signal;
  let response: Response;
  try {
    response = await fetcher(url, { credentials: 'same-origin', cache: 'no-store', signal, headers: { accept: 'application/pdf, application/octet-stream;q=0.9' } });
  } catch (error) {
    throw new PdfBytesError(signal?.aborted === true || (error as { name?: unknown } | null)?.name === 'AbortError' ? 'cancelled' : 'network');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new PdfBytesError(response.status === 404 ? 'not-found' : response.status === 401 || response.status === 403 ? 'denied' : 'network');
  }
  if (response.redirected) {
    await response.body?.cancel().catch(() => undefined);
    throw new PdfBytesError('denied');
  }
  const length = Number(response.headers.get('content-length'));
  const total = Number.isFinite(length) && length > 0 ? length : null;
  if (total !== null && total > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new PdfBytesError('too-large');
  }
  const reader = response.body?.getReader();
  try {
    if (reader === undefined) {
      const whole = new Uint8Array(await response.arrayBuffer());
      if (whole.length > maxBytes) throw new PdfBytesError('too-large');
      options.onProgress?.({ loaded: whole.length, total: whole.length });
      return whole;
    }
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      loaded += value.length;
      if (loaded > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PdfBytesError('too-large');
      }
      chunks.push(value);
      options.onProgress?.({ loaded, total });
    }
    const out = new Uint8Array(loaded);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  } catch (error) {
    if (error instanceof PdfBytesError) throw error;
    throw new PdfBytesError(signal?.aborted === true || (error as { name?: unknown } | null)?.name === 'AbortError' ? 'cancelled' : 'network');
  }
}

/**
 * The bytes of a PDF attachment for the viewer. On the Hub web build they come from the blob route as above; on the desktop copy (no http route) they are read over IPC from the replica into a
 * Blob, the same read `SaveSphereAttachmentFiles` uses for a preview. A file over the 256 MiB the page opens in memory is refused before anything is read.
 */
@Injectable({ providedIn: 'root' })
export class SaveSpherePdfBytes {
  private readonly replica = inject(SAVESPHERE).replica ?? null;
  private readonly fetcher = inject(PDF_FETCH);

  async load(row: Pick<AttachmentRowModel, 'id' | 'downloadHref' | 'local'>, size: number, options: { signal?: AbortSignal; onProgress?: (progress: PdfBytesProgress) => void } = {}): Promise<Uint8Array> {
    if (size > ATTACHMENT_OPEN_MAX_BYTES) throw new PdfBytesError('too-large');
    if (isAborted(options.signal)) throw new PdfBytesError('cancelled');
    if (row.local !== null) {
      if (this.replica === null || !row.local.canOpen) throw new PdfBytesError('unavailable', row.local.note ?? undefined);
      try {
        const file = await this.replica.readAttachment(row.id);
        if (isAborted(options.signal)) throw new PdfBytesError('cancelled');
        if (file.blob.size > ATTACHMENT_OPEN_MAX_BYTES) throw new PdfBytesError('too-large');
        const bytes = new Uint8Array(await file.blob.arrayBuffer());
        options.onProgress?.({ loaded: bytes.length, total: bytes.length });
        return bytes;
      } catch (error) {
        if (error instanceof PdfBytesError) throw error;
        throw new PdfBytesError('unavailable', error instanceof SaveSphereError ? error.message : undefined);
      }
    }
    if (row.downloadHref === null) throw new PdfBytesError('unavailable');
    return readBlobBytes(row.downloadHref, { signal: options.signal, onProgress: options.onProgress, fetcher: this.fetcher });
  }
}
