import { READABLE_WORKER_KIND, readableExtractWorker } from '../savesphere/processing/readable-worker.js';
import type { WorkerJobImplementations } from './job-worker-host.js';

/**
 * The code a job worker process runs, keyed by job kind (32-SS1, Milestone 834). A later SaveSphere phase registers its `worker` kinds here (text extraction, OCR, embedding, import
 * parsing) next to a `WorkerJobHandler` declaration for the same kind in the Hub's handler map where the queue runs it directly. Code in this map runs without a database handle, Hub
 * secrets or a network policy beyond the operating system's, and receives file paths or a payload, never a connection.
 *
 * 32-SS3 (Milestone 896 part B): `capture.extract-readable`, the readable-text extraction. It is NOT a queue kind (no job of that kind is ever enqueued): the `capture.readable-text` job runs
 * in the Hub (it needs the database, the blob store and the fetcher) and hands the HTML to this implementation through the worker pool (`savesphere/processing/extraction-runner.ts`).
 */
export const PRODUCTION_WORKER_JOB_HANDLERS: WorkerJobImplementations = {
  [READABLE_WORKER_KIND]: readableExtractWorker,
};
