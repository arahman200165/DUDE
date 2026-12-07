import { readFile, writeFile } from 'node:fs/promises';
import { PermanentJobError } from '../../queue/job-error.js';
import type { WorkerJobImplementation } from '../../workers/job-worker-host.js';

/**
 * The worker-side code of the readable-text extraction (32-SS3, Milestone 896 part B): the implementation of the worker job kind `capture.extract-readable`, registered in
 * `workers/worker-job-handlers.ts`. The Hub (`extraction-runner.ts`) writes the page's HTML to an input file in its own work directory and starts this in a child process (the Hub
 * executable re-spawned as `--internal-worker job`, `NODE_OPTIONS=--max-old-space-size=256`, an allowlisted environment, a wall-clock kill). The child has no database, no secret and
 * no network policy of its own; it reads the input file, extracts, writes the output file and answers with a small closed outcome, because a result line is capped at 1 MiB and the
 * article is not.
 *
 * Expected outcomes are RETURNED (`outcome: 'ok' | 'too-complex' | 'no-article'`), never thrown; a throw is an unexpected failure the parent treats as retryable.
 */
export const READABLE_WORKER_KIND = 'capture.extract-readable';
/** The largest input the child reads (the fetcher's 5 MiB HTML cap, decoded to UTF-8, with room for multi-byte text). */
export const READABLE_INPUT_MAX_BYTES = 16 * 1024 * 1024;

export interface ReadableWorkerPayload {
  inputPath: string;
  outputPath: string;
  url: string;
  maxElemsToParse?: number;
}

function parsePayload(payload: unknown): ReadableWorkerPayload {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new PermanentJobError('The extraction payload must be an object.');
  const p = payload as Record<string, unknown>;
  if (typeof p['inputPath'] !== 'string' || typeof p['outputPath'] !== 'string' || typeof p['url'] !== 'string') throw new PermanentJobError('The extraction payload is incomplete.');
  const maxElems = p['maxElemsToParse'];
  return { inputPath: p['inputPath'], outputPath: p['outputPath'], url: p['url'], ...(typeof maxElems === 'number' && Number.isInteger(maxElems) && maxElems > 0 ? { maxElemsToParse: maxElems } : {}) };
}

export const readableExtractWorker: WorkerJobImplementation = async ({ payload }) => {
  const request = parsePayload(payload);
  const bytes = await readFile(request.inputPath);
  if (bytes.length > READABLE_INPUT_MAX_BYTES) return { summary: 'The page is too large.', data: { outcome: 'too-complex', detail: 'size' } };
  // Loaded here, not at the top of the module: the Hub process imports `worker-job-handlers.ts` and must not pay for (or hold) the DOM libraries.
  const { extractReadable } = await import('./readable-extract.js');
  const result = await extractReadable(bytes.toString('utf8'), { url: request.url, ...(request.maxElemsToParse === undefined ? {} : { maxElemsToParse: request.maxElemsToParse }) });
  if (!result.ok) return { summary: 'The page was not extracted.', data: result.reason === 'too-complex' ? { outcome: 'too-complex', detail: result.detail } : { outcome: 'no-article' } };
  await writeFile(request.outputPath, JSON.stringify(result.article), { encoding: 'utf8', flag: 'w' });
  return { summary: 'The page was extracted.', data: { outcome: 'ok', markdownChars: result.article.markdown.length } };
};
