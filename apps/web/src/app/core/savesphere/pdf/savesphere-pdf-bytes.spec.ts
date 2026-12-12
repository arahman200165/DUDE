import { describe, expect, it, vi } from 'vitest';
import { PdfBytesError, readBlobBytes } from './savesphere-pdf-bytes';
import { canOpenInPdfViewer, isPdfMediaType, pdfViewerRoute } from './savesphere-pdf-open';

const streamOf = (chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

const respond = (body: ReadableStream<Uint8Array> | null, init: ResponseInit = {}): Response => new Response(body, { status: 200, ...init });

describe('readBlobBytes', () => {
  it('reads the stream into one array, reports progress and sends the owner credentials without navigating', async () => {
    const fetcher = vi.fn(async () => respond(streamOf([new Uint8Array([1, 2]), new Uint8Array([3])]), { headers: { 'content-length': '3' } }));
    const progress: number[] = [];
    const bytes = await readBlobBytes('/api/v1/savesphere/blobs/abc', { fetcher: fetcher as unknown as typeof fetch, onProgress: (p) => progress.push(p.loaded) });
    expect([...bytes]).toEqual([1, 2, 3]);
    expect(progress).toEqual([2, 3]);
    const init = (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.credentials).toBe('same-origin');
    expect(init.cache).toBe('no-store');
  });

  it('refuses a declared length over the ceiling before reading a byte', async () => {
    const fetcher = vi.fn(async () => respond(streamOf([new Uint8Array(1)]), { headers: { 'content-length': '999' } }));
    await expect(readBlobBytes('/b', { fetcher: fetcher as unknown as typeof fetch, maxBytes: 100 })).rejects.toMatchObject({ reason: 'too-large' });
  });

  it('stops a stream that outgrows the ceiling without a declared length', async () => {
    const fetcher = vi.fn(async () => respond(streamOf([new Uint8Array(60), new Uint8Array(60)])));
    await expect(readBlobBytes('/b', { fetcher: fetcher as unknown as typeof fetch, maxBytes: 100 })).rejects.toMatchObject({ reason: 'too-large' });
  });

  it('maps statuses to the closed failures with fixed sentences, never the server text', async () => {
    const reason = async (status: number): Promise<string> => {
      const fetcher = async () => respond(null, { status, statusText: 'secret detail' });
      try {
        await readBlobBytes('/b', { fetcher: fetcher as unknown as typeof fetch });
      } catch (error) {
        expect((error as Error).message).not.toContain('secret');
        return (error as PdfBytesError).reason;
      }
      return 'none';
    };
    expect(await reason(404)).toBe('not-found');
    expect(await reason(401)).toBe('denied');
    expect(await reason(403)).toBe('denied');
    expect(await reason(500)).toBe('network');
  });

  it('reports a cancelled request as cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetcher = async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    };
    await expect(readBlobBytes('/b', { fetcher: fetcher as unknown as typeof fetch, signal: controller.signal })).rejects.toMatchObject({ reason: 'cancelled' });
  });

  it('treats a network failure as a retryable network error', async () => {
    const fetcher = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(readBlobBytes('/b', { fetcher: fetcher as unknown as typeof fetch })).rejects.toMatchObject({ reason: 'network' });
  });
});

describe('opening a PDF in the viewer', () => {
  it('knows a PDF media type with or without parameters', () => {
    expect(isPdfMediaType('application/pdf')).toBe(true);
    expect(isPdfMediaType('Application/PDF; charset=binary')).toBe(true);
    expect(isPdfMediaType('application/x-pdf')).toBe(true);
    expect(isPdfMediaType('image/png')).toBe(false);
    expect(isPdfMediaType('application/pdfx')).toBe(false);
  });

  it('builds the route and offers the viewer only for a live, reachable PDF', () => {
    expect(pdfViewerRoute('i1', 'a1')).toEqual(['/savesphere', 'i1', 'pdf', 'a1']);
    const base = { mediaType: 'application/pdf', trashed: false, local: null, downloadHref: '/api/v1/savesphere/blobs/x' };
    expect(canOpenInPdfViewer(base)).toBe(true);
    expect(canOpenInPdfViewer({ ...base, trashed: true })).toBe(false);
    expect(canOpenInPdfViewer({ ...base, mediaType: 'text/plain' })).toBe(false);
    expect(canOpenInPdfViewer({ ...base, downloadHref: null })).toBe(false);
    expect(canOpenInPdfViewer({ ...base, downloadHref: null, local: { canOpen: true, note: null } as never })).toBe(true);
    expect(canOpenInPdfViewer({ ...base, downloadHref: null, local: { canOpen: false, note: 'x' } as never })).toBe(false);
  });
});
