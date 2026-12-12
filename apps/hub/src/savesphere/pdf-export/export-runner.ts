import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { Transform } from 'node:stream';
import { SAVESPHERE_PDF_EXPORT_ERROR_CODES } from '@dude-devtools/contracts/hub';
import type { SaveSpherePdfExportErrorCode } from '@dude-devtools/contracts/hub';
import { WorkerJobError } from '../../workers/worker-pool.js';
import type { WorkerRunner } from '../../workers/worker-pool.js';
import type { BlobRange } from '../../blobs/blob-store.js';
import { EXPORT_MAX_PDF_BYTES } from './export-engine.js';
import type { ExportPlan } from './export-types.js';
import { EXPORT_WORKER_KIND } from './export-worker.js';

/**
 * The Hub side of "Export annotated copy" (32-SS4, Milestone 980, PD-227, PD-229, PD-236). The library runs in a CHILD PROCESS of the Hub's worker pool, never in the Hub:
 *
 * - **Checks first, in the Hub.** The blob's recorded size against `EXPORT_MAX_PDF_BYTES` before a byte is copied, so an oversize original never starts a child.
 * - **The original is hashed on the way out and again after the run.** The copy the child reads must hash to the blob's SHA-256, and neither the copy nor the blob in the store may hash differently once the
 *   child is done: the original is never rewritten, and a run that would have changed it aborts with `worker-failed` instead of storing anything.
 * - **A heap ceiling AND a wall-clock kill** (`EXPORT_MEMORY_MB`, `EXPORT_TIMEOUT_MS`): a heap limit does not stop a CPU hang and the library holds a whole document in memory, so an out-of-memory abort is
 *   `too-large` and a kill is `timeout`; both are properties of the file and are not retried. A crash is `worker-failed` and is retried.
 * - **Concurrency 1.** Exports are serialised here; further calls wait their turn.
 * - **Files, not lines.** The original and the plan go to files in a private directory under `workDir`, the result PDF comes back as a file; the directory is removed after every run.
 */
export const EXPORT_TIMEOUT_MS = 120_000;
export const EXPORT_MEMORY_MB = 1024;
/** An incremental write adds a few appearance streams per annotation; a flattened rewrite can be larger than the original. */
export const EXPORT_OUTPUT_MAX_BYTES = EXPORT_MAX_PDF_BYTES * 2 + 64 * 1024 * 1024;

export type PdfExportOutcome =
  | { ok: true; bytes: Buffer; written: number; warnings: number; pages: number }
  | { ok: false; code: SaveSpherePdfExportErrorCode; retryable: boolean };

export interface PdfExportRequest {
  /** Opens the original (or a range of it) as a byte stream. */
  open: (range?: BlobRange) => Promise<Readable>;
  size: number;
  /** The SHA-256 the blob is recorded under. */
  sha256: string;
  plan: ExportPlan;
  flatten: boolean;
  signal?: AbortSignal;
}

export type PdfExporter = (request: PdfExportRequest) => Promise<PdfExportOutcome>;

export interface PdfExporterOptions {
  workers: WorkerRunner;
  workDir: string;
  timeoutMs?: number;
  memoryLimitMb?: number;
  /** The worker kind to run (default `pdf.export-document`); specs substitute a misbehaving one. */
  kind?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCode = (value: unknown): value is SaveSpherePdfExportErrorCode => typeof value === 'string' && (SAVESPHERE_PDF_EXPORT_ERROR_CODES as readonly string[]).includes(value);

/** Hashes a stream as it passes through. */
function hashing(): { transform: Transform; digest: () => string } {
  const hash = createHash('sha256');
  const transform = new Transform({ transform(chunk: Buffer, _encoding, callback) { hash.update(chunk); callback(null, chunk); } });
  return { transform, digest: () => hash.digest('hex') };
}

async function hashStream(stream: Readable): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of stream as AsyncIterable<Buffer>) hash.update(chunk);
  return hash.digest('hex');
}

export function createPdfExporter(options: PdfExporterOptions): PdfExporter {
  const timeoutMs = options.timeoutMs ?? EXPORT_TIMEOUT_MS;
  const memoryLimitMb = options.memoryLimitMb ?? EXPORT_MEMORY_MB;
  const kind = options.kind ?? EXPORT_WORKER_KIND;
  let tail: Promise<unknown> = Promise.resolve();
  let counter = 0;

  async function runOne(request: PdfExportRequest): Promise<PdfExportOutcome> {
    if (request.size > EXPORT_MAX_PDF_BYTES) return { ok: false, code: 'too-large', retryable: false };
    await mkdir(options.workDir, { recursive: true });
    const dir = await mkdtemp(path.join(options.workDir, 'p-'));
    counter += 1;
    try {
      const inputPath = path.join(dir, 'original.pdf');
      const planPath = path.join(dir, 'plan.json');
      const outputPath = path.join(dir, 'annotated.pdf');
      const before = hashing();
      await pipeline(await request.open(), before.transform, createWriteStream(inputPath, { flags: 'w' }));
      // The bytes the store gave must be the bytes the blob is recorded under (a corrupt blob is not exported), and the plan goes next to them.
      if (before.digest() !== request.sha256) return { ok: false, code: 'worker-failed', retryable: false };
      await writeFile(planPath, JSON.stringify(request.plan), { encoding: 'utf8', flag: 'w' });
      let outcome: Record<string, unknown> | undefined;
      try {
        const result = await options.workers.run(
          { jobId: `pdf-export-${process.pid}-${counter}`, kind, attempt: 1, timeoutMs, memoryLimitMb, payload: { inputPath, planPath, outputPath, flatten: request.flatten } },
          request.signal === undefined ? {} : { signal: request.signal },
        );
        outcome = isRecord(result.data) ? result.data : undefined;
      } catch (error) {
        if (error instanceof WorkerJobError) {
          if (error.code === 'timeout') return { ok: false, code: 'timeout', retryable: false };
          if (error.code === 'oom') return { ok: false, code: 'too-large', retryable: false };
        }
        return { ok: false, code: 'worker-failed', retryable: true };
      }
      // The original is unchanged: the child's copy and the blob in the store hash as before.
      const afterCopy = createHash('sha256').update(await readFile(inputPath)).digest('hex');
      const afterBlob = await hashStream(await request.open());
      if (afterCopy !== request.sha256 || afterBlob !== request.sha256) return { ok: false, code: 'worker-failed', retryable: false };
      const verdict = outcome?.['outcome'];
      if (verdict === 'refused') {
        const code = outcome?.['code'];
        return { ok: false, code: isCode(code) ? code : 'worker-failed', retryable: false };
      }
      if (verdict !== 'ok') return { ok: false, code: 'worker-failed', retryable: true };
      if ((await stat(outputPath)).size > EXPORT_OUTPUT_MAX_BYTES) return { ok: false, code: 'too-large', retryable: false };
      const written = typeof outcome?.['written'] === 'number' ? outcome['written'] : 0;
      const pages = typeof outcome?.['pages'] === 'number' ? outcome['pages'] : 0;
      const warnings = Array.isArray(outcome?.['warnings']) ? outcome['warnings'].length : 0;
      return { ok: true, bytes: await readFile(outputPath), written, warnings, pages };
    } catch {
      return { ok: false, code: 'worker-failed', retryable: true };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return (request) => {
    const run = tail.then(() => (request.signal?.aborted === true ? ({ ok: false, code: 'worker-failed', retryable: true } as const) : runOne(request)));
    tail = run.catch(() => undefined);
    return run;
  };
}
