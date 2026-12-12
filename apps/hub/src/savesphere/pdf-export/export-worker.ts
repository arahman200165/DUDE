import { readFile, stat, writeFile } from 'node:fs/promises';
import { PermanentJobError } from '../../queue/job-error.js';
import type { WorkerJobImplementation } from '../../workers/job-worker-host.js';
import { EXPORT_MAX_PDF_BYTES, exportAnnotatedPdf } from './export-engine.js';
import type { ExportPlan } from './export-types.js';

/**
 * The worker-side code of "Export annotated copy" (32-SS4, Milestone 980, PD-227): the implementation of the worker job kind `pdf.export-document`, registered in `workers/worker-job-handlers.ts`. The Hub
 * (`export-runner.ts`) copies the original into an input file in a private directory, writes the plan next to it and starts this in a child process of the worker pool (the Hub executable re-spawned as
 * `--internal-worker job`, a heap ceiling, an allowlisted environment, a wall-clock kill). The child has no database, no secret and no Yjs: it reads two files, runs the engine and writes the result PDF to a
 * third. Expected refusals (an encrypted file, a hostile one) are RETURNED as a closed code, never thrown: a throw is an unexpected failure the parent treats as retryable, and a retried hostile file is still hostile.
 */
export const EXPORT_WORKER_KIND = 'pdf.export-document';
const PLAN_MAX_BYTES = 32 * 1024 * 1024;

export interface ExportWorkerPayload {
  inputPath: string;
  planPath: string;
  outputPath: string;
  flatten: boolean;
}

function parsePayload(payload: unknown): ExportWorkerPayload {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new PermanentJobError('The export payload must be an object.');
  const p = payload as Record<string, unknown>;
  if (typeof p['inputPath'] !== 'string' || typeof p['planPath'] !== 'string' || typeof p['outputPath'] !== 'string' || typeof p['flatten'] !== 'boolean') throw new PermanentJobError('The export payload is incomplete.');
  return { inputPath: p['inputPath'], planPath: p['planPath'], outputPath: p['outputPath'], flatten: p['flatten'] };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The plan comes from the Hub, but the child checks its shape anyway: a wrong shape is a refusal, not a crash. */
function parsePlan(raw: unknown): ExportPlan | undefined {
  if (!isRecord(raw) || !Array.isArray(raw['pages']) || typeof raw['annotations'] !== 'number') return undefined;
  const pages = raw['pages'];
  for (const page of pages) {
    if (!isRecord(page) || !Number.isInteger(page['pageIndex']) || !Array.isArray(page['markup']) || !Array.isArray(page['notes']) || !Array.isArray(page['textBoxes']) || !Array.isArray(page['ink'])) return undefined;
  }
  return { pages: pages as ExportPlan['pages'], annotations: raw['annotations'], skipped: typeof raw['skipped'] === 'number' ? raw['skipped'] : 0 };
}

export const pdfExportWorker: WorkerJobImplementation = async ({ payload }) => {
  const request = parsePayload(payload);
  if ((await stat(request.inputPath)).size > EXPORT_MAX_PDF_BYTES) return { summary: 'The PDF is too large.', data: { outcome: 'refused', code: 'too-large' } };
  if ((await stat(request.planPath)).size > PLAN_MAX_BYTES) return { summary: 'The plan is too large.', data: { outcome: 'refused', code: 'too-large' } };
  const input = new Uint8Array(await readFile(request.inputPath));
  let plan: ExportPlan | undefined;
  try { plan = parsePlan(JSON.parse(await readFile(request.planPath, 'utf8')) as unknown); } catch { plan = undefined; }
  if (plan === undefined) return { summary: 'The plan was not readable.', data: { outcome: 'refused', code: 'worker-failed' } };
  const result = await exportAnnotatedPdf(input, plan, { flatten: request.flatten });
  if (!result.ok) return { summary: 'The copy was not made.', data: { outcome: 'refused', code: result.code } };
  await writeFile(request.outputPath, result.bytes, { flag: 'w' });
  return {
    summary: 'The copy was made.',
    data: { outcome: 'ok', written: result.written, pages: result.pages, flattened: result.flattened, warnings: result.warnings.slice(0, 40).map((w) => [w.code, w.id]) },
  };
};
