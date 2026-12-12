import type { PdfJsModule } from './types.js';

/**
 * Tells pdf.js where its worker is. The viewer never hard-codes a URL: the host supplies either a ready worker (`workerPort`, one per document; the host terminates it after `destroy()`) or a URL
 * (`workerSrc`). The web bundles pdf.js and its worker as lazy chunks and passes a module `Worker`; Android (Milestone 979) passes a classic blob worker, because a module worker from a `blob:` URL
 * fails under the `about:blank` origin (Milestone 965).
 */
export function configurePdfWorker(pdfjs: PdfJsModule, worker: { workerPort?: Worker | null; workerSrc?: string }): void {
  if (worker.workerPort !== undefined && worker.workerPort !== null) pdfjs.GlobalWorkerOptions.workerPort = worker.workerPort;
  else if (worker.workerSrc !== undefined) pdfjs.GlobalWorkerOptions.workerSrc = worker.workerSrc;
}
