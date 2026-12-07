import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { WorkerJobError } from '../../workers/worker-pool.js';
import type { WorkerRunner } from '../../workers/worker-pool.js';
import { precheckHtml } from './precheck.js';
import { MAX_ELEMS_TO_PARSE } from './readable-extract.js';
import type { ReadableArticle } from './readable-extract.js';
import { READABLE_WORKER_KIND } from './readable-worker.js';

/**
 * The Hub side of the readable-text extraction (32-SS3, Milestone 896 part B, PD-190, PD-198). The DOM work runs in a CHILD PROCESS of the Hub's worker pool, never in the Hub:
 *
 * - **Pre-scan first, in the Hub.** A document the linear pre-scan refuses (`precheck.ts`) never starts a child. The child runs the same pre-scan again before it builds a DOM.
 * - **A heap ceiling AND a wall-clock kill.** The child runs with `--max-old-space-size=256` (default `EXTRACTION_MEMORY_MB`) and the pool kills its process tree when `EXTRACTION_TIMEOUT_MS` passes.
 *   A heap limit alone does not stop a CPU hang (15 of the spike's 44 benchmark rows needed the kill). An out-of-memory abort and a kill are definite answers (`out-of-memory`, `timeout`).
 * - **Concurrency 1.** Extractions are serialised here (a page in a DOM is the heaviest thing the Hub does); further calls wait their turn.
 * - **Files, not lines.** The HTML goes to an input file in a private work directory under `workDir`, the article comes back as an output file; the protocol line carries only a small outcome.
 *   The directory is removed after every run, and `workDir` is swept by the pool's `start()` when it lives under the pool's scratch root.
 *
 * Outcomes are values. `{ ok: false, retryable: false }` is a property of the page (`too-complex`, `no-article`, `timeout`, `out-of-memory`) and is recorded, not retried; `retryable: true`
 * (`crashed`, `unavailable`) is a failure of the process, and the job retries it.
 */
export const EXTRACTION_TIMEOUT_MS = 30_000;
export const EXTRACTION_MEMORY_MB = 256;
/** The child's output file is read only up to this size (a 5 MiB page cannot produce more than a few times its size in Markdown). */
export const EXTRACTION_OUTPUT_MAX_BYTES = 24 * 1024 * 1024;

export type ReadableFailureReason = 'too-complex' | 'no-article' | 'timeout' | 'out-of-memory' | 'crashed' | 'unavailable';

export type ExtractionOutcome =
  | { ok: true; article: ReadableArticle }
  | { ok: false; reason: ReadableFailureReason; retryable: boolean };

export interface ExtractionRequest {
  html: string;
  /** The page's final URL: relative links and images are resolved against it. */
  url: string;
  signal?: AbortSignal;
}

export type ReadableExtractor = (request: ExtractionRequest) => Promise<ExtractionOutcome>;

export interface ExtractionRunnerOptions {
  /** The worker pool (production: the queue's pool; specs: a pool that spawns a test bundle). */
  workers: WorkerRunner;
  /** A directory the runner may create private per-run directories in. */
  workDir: string;
  timeoutMs?: number;
  memoryLimitMb?: number;
  /** The worker kind to run (default `capture.extract-readable`); specs substitute a misbehaving one. */
  kind?: string;
  maxElemsToParse?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function parseArticle(raw: unknown): ReadableArticle | null {
  if (!isRecord(raw) || typeof raw['markdown'] !== 'string') return null;
  return { title: text(raw['title']), byline: text(raw['byline']), excerpt: text(raw['excerpt']), siteName: text(raw['siteName']), lang: text(raw['lang']), markdown: raw['markdown'] };
}

export function createReadableExtractor(options: ExtractionRunnerOptions): ReadableExtractor {
  const timeoutMs = options.timeoutMs ?? EXTRACTION_TIMEOUT_MS;
  const memoryLimitMb = options.memoryLimitMb ?? EXTRACTION_MEMORY_MB;
  const kind = options.kind ?? READABLE_WORKER_KIND;
  let tail: Promise<unknown> = Promise.resolve();
  let counter = 0;

  async function runOne(request: ExtractionRequest): Promise<ExtractionOutcome> {
    if (precheckHtml(request.html).ok === false) return { ok: false, reason: 'too-complex', retryable: false };
    await mkdir(options.workDir, { recursive: true });
    const dir = await mkdtemp(path.join(options.workDir, 'x-'));
    counter += 1;
    try {
      const inputPath = path.join(dir, 'page.html');
      const outputPath = path.join(dir, 'article.json');
      await writeFile(inputPath, request.html, 'utf8');
      let outcome: Record<string, unknown> | undefined;
      try {
        const result = await options.workers.run(
          {
            jobId: `readable-${process.pid}-${counter}`, kind, attempt: 1, timeoutMs, memoryLimitMb,
            payload: { inputPath, outputPath, url: request.url, maxElemsToParse: options.maxElemsToParse ?? MAX_ELEMS_TO_PARSE },
          },
          request.signal === undefined ? {} : { signal: request.signal },
        );
        outcome = isRecord(result.data) ? result.data : undefined;
      } catch (error) {
        if (error instanceof WorkerJobError) {
          if (error.code === 'timeout') return { ok: false, reason: 'timeout', retryable: false };
          if (error.code === 'oom') return { ok: false, reason: 'out-of-memory', retryable: false };
          return { ok: false, reason: 'crashed', retryable: true };
        }
        return { ok: false, reason: 'crashed', retryable: true };
      }
      const verdict = outcome?.['outcome'];
      if (verdict === 'too-complex') return { ok: false, reason: 'too-complex', retryable: false };
      if (verdict === 'no-article') return { ok: false, reason: 'no-article', retryable: false };
      if (verdict !== 'ok') return { ok: false, reason: 'crashed', retryable: true };
      const size = (await stat(outputPath)).size;
      if (size > EXTRACTION_OUTPUT_MAX_BYTES) return { ok: false, reason: 'too-complex', retryable: false };
      const article = parseArticle(JSON.parse(await readFile(outputPath, 'utf8')) as unknown);
      return article === null ? { ok: false, reason: 'crashed', retryable: true } : { ok: true, article };
    } catch {
      return { ok: false, reason: 'crashed', retryable: true };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return (request) => {
    const run = tail.then(() => (request.signal?.aborted === true ? ({ ok: false, reason: 'unavailable', retryable: true } as const) : runOne(request)));
    tail = run.catch(() => undefined);
    return run;
  };
}
