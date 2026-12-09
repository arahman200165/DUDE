import { readFile, writeFile } from 'node:fs/promises';
import { PermanentJobError } from '../../queue/job-error.js';
import type { WorkerJobImplementation } from '../../workers/job-worker-host.js';
import { extractDocumentText } from './document-extract.js';
import type { TextKind } from './detect-type.js';

/**
 * The worker-side code of the text-extraction processors (32-SS3, Milestone 917, PD-198): the implementation of the worker job kind `capture.extract-document`, registered in
 * `workers/worker-job-handlers.ts`. The Hub (`document-extractor.ts`) copies the original (or its first bytes) into an input file in a private work directory and starts this in a child process of the
 * worker pool (the Hub executable re-spawned as `--internal-worker job`, a heap ceiling, an allowlisted environment, a wall-clock kill). The child has no database, no secret and reads one file; the
 * result is written to an output file (a result line is capped at 1 MiB and a document's text is not) and the answer is a small closed outcome. Expected refusals are RETURNED, never thrown: a throw is
 * an unexpected failure the parent treats as retryable, and a retried bomb is still a bomb.
 */
export const DOCUMENT_WORKER_KIND = 'capture.extract-document';
/** The largest input the child reads, whatever the parent says. */
export const DOCUMENT_INPUT_MAX_BYTES = 128 * 1024 * 1024;

export interface DocumentWorkerPayload {
  inputPath: string;
  outputPath: string;
  kind: TextKind;
  encoding?: 'utf-8' | 'windows-1252';
  language?: string;
  fileTruncated?: boolean;
}

const KINDS: ReadonlySet<string> = new Set(['pdf', 'html', 'eml', 'markdown', 'text', 'code']);

function parsePayload(payload: unknown): DocumentWorkerPayload {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new PermanentJobError('The extraction payload must be an object.');
  const p = payload as Record<string, unknown>;
  if (typeof p['inputPath'] !== 'string' || typeof p['outputPath'] !== 'string' || typeof p['kind'] !== 'string' || !KINDS.has(p['kind'])) throw new PermanentJobError('The extraction payload is incomplete.');
  return {
    inputPath: p['inputPath'], outputPath: p['outputPath'], kind: p['kind'] as TextKind,
    ...(p['encoding'] === 'utf-8' || p['encoding'] === 'windows-1252' ? { encoding: p['encoding'] } : {}),
    ...(typeof p['language'] === 'string' ? { language: p['language'].slice(0, 32) } : {}),
    ...(p['fileTruncated'] === true ? { fileTruncated: true } : {}),
  };
}

export const documentExtractWorker: WorkerJobImplementation = async ({ payload }) => {
  const request = parsePayload(payload);
  const bytes = await readFile(request.inputPath);
  if (bytes.length > DOCUMENT_INPUT_MAX_BYTES) return { summary: 'The file is too large.', data: { outcome: 'refused', reason: 'too-complex' } };
  const result = await extractDocumentText({
    kind: request.kind, bytes,
    ...(request.encoding === undefined ? {} : { encoding: request.encoding }),
    ...(request.language === undefined ? {} : { language: request.language }),
    ...(request.fileTruncated === true ? { fileTruncated: true } : {}),
  });
  if (!result.ok) return { summary: 'The file was not read.', data: { outcome: 'refused', reason: result.reason } };
  const { ok: _ok, ...output } = result;
  await writeFile(request.outputPath, JSON.stringify(output), { encoding: 'utf8', flag: 'w' });
  return { summary: 'The file was read.', data: { outcome: 'ok', chars: output.text.length } };
};
