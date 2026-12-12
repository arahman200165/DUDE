import { InjectionToken } from '@angular/core';
import type { PdfViewer as PdfViewerClass, PdfViewerOptions, ThumbnailStrip as ThumbnailStripClass } from '@dude-devtools/savesphere-pdf/viewer';

/**
 * Everything the PDF reader needs from pdf.js and the viewer package, loaded on demand (32-SS4, Milestone 977, PD-225): the viewer chunk, the pdf.js chunk and the worker chunk are separate lazy
 * chunks, requested only when a PDF is opened, so the initial bundle does not grow. A test provides a fake runtime through `PDF_RUNTIME_LOADER`.
 */
export interface PdfRuntime {
  readonly PdfViewer: typeof PdfViewerClass;
  readonly ThumbnailStrip: typeof ThumbnailStripClass;
  /** Creates a viewer on `container` with this runtime's pdf.js and a fresh worker, which `dispose` terminates. */
  createViewer(options: Omit<PdfViewerOptions, 'pdfjs'>): { viewer: PdfViewerClass; dispose(): void };
}

export async function loadPdfRuntime(): Promise<PdfRuntime> {
  const [viewerModule, pdfjs] = await Promise.all([import('@dude-devtools/savesphere-pdf/viewer'), import('pdfjs-dist/legacy/build/pdf.mjs')]);
  return {
    PdfViewer: viewerModule.PdfViewer,
    ThumbnailStrip: viewerModule.ThumbnailStrip,
    createViewer(options) {
      // One worker per viewer; the host owns its lifecycle (the viewer only tells pdf.js where it is).
      const worker = new Worker(new URL('./savesphere-pdf.worker', import.meta.url), { type: 'module' });
      viewerModule.configurePdfWorker(pdfjs, { workerPort: worker });
      const viewer = new viewerModule.PdfViewer({ ...options, pdfjs });
      return { viewer, dispose: () => worker.terminate() };
    },
  };
}

export const PDF_RUNTIME_LOADER = new InjectionToken<() => Promise<PdfRuntime>>('DUDE-DevTools SaveSphere PDF runtime loader', {
  providedIn: 'root',
  factory: () => loadPdfRuntime,
});
