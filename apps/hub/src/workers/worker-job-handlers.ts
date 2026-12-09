import { MAIL_WORKER_KIND, mailParseWorker } from '../savesphere/mail/mail-worker.js';
import { READABLE_WORKER_KIND, readableExtractWorker } from '../savesphere/processing/readable-worker.js';
import type { WorkerJobImplementations } from './job-worker-host.js';

/**
 * The code a job worker process runs, keyed by job kind (32-SS1, Milestone 834). A later SaveSphere phase registers its `worker` kinds here (text extraction, OCR, embedding, import
 * parsing) next to a `WorkerJobHandler` declaration for the same kind in the Hub's handler map where the queue runs it directly. Code in this map runs without a database handle, Hub
 * secrets or a network policy beyond the operating system's, and receives file paths or a payload, never a connection.
 *
 * 32-SS3 (Milestone 896 part B): `capture.extract-readable`, the readable-text extraction. It is NOT a queue kind (no job of that kind is ever enqueued): the `capture.readable-text` job runs
 * in the Hub (it needs the database, the blob store and the fetcher) and hands the HTML to this implementation through the worker pool (`savesphere/processing/extraction-runner.ts`).
 *
 * 32-SS3 (Milestone 905): `mail.parse`, the parse of ONE raw mail message (`postal-mime` and the allowlist HTML-to-Markdown converter). Like the readable-text kind it is not a queue kind: the mail pipeline
 * (`savesphere/mail/mail-parser.ts`) hands it a file and reads the result files back, at most two at a time.
 */
export const PRODUCTION_WORKER_JOB_HANDLERS: WorkerJobImplementations = {
  [READABLE_WORKER_KIND]: readableExtractWorker,
  [MAIL_WORKER_KIND]: mailParseWorker,
};
