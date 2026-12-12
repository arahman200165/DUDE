import type { WorkerRunner } from '../../workers/worker-pool.js';
import { createPdfExporter } from './export-runner.js';
import type { PdfExporter } from './export-runner.js';
import { pdfExportWorker } from './export-worker.js';

/**
 * Spec kit (never imported by production code): the export worker run in this process, so a service or route spec exercises the real runner (file contract, hashing, limits) and the real engine without
 * spawning a child. The child-process behaviour (kill, heap ceiling, crash) is specced in `export-runner.spec.ts` against a real pool.
 */
export function inProcessExportWorkers(): WorkerRunner {
  return {
    async run(request) {
      return pdfExportWorker({ jobId: request.jobId, kind: request.kind, payload: request.payload, attempt: request.attempt, progress: () => undefined });
    },
    async shutdown() { /* nothing to stop */ },
  };
}

export const inProcessPdfExporter = (workDir: string): PdfExporter => createPdfExporter({ workers: inProcessExportWorkers(), workDir });
