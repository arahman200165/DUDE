import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { WorkerJobError } from '../../workers/worker-pool.js';
import type { WorkerRunner } from '../../workers/worker-pool.js';
import type { BlobRange } from '../../blobs/blob-store.js';
import type { DocumentExtraction, DocumentFailure } from './document-extract.js';
import { DOCUMENT_WORKER_KIND } from './document-worker.js';
import type { DetectedType } from './detect-type.js';
import type { PdfPageFlag } from './pdf-extract.js';

/**
 * The Hub side of the text-extraction processors (32-SS3, Milestone 917, PD-198). The parsers (`pdfjs-dist`, `linkedom`, `postal-mime`) run in a CHILD PROCESS of the Hub's worker pool, never in the Hub:
 *
 * - **Type first, in the Hub.** `detect-type.ts` has already decided from the first bytes; this function only receives a type that has text. The input ceiling for the kind is checked against the
 *   blob's recorded size BEFORE a byte is copied, so an oversize original never starts a child.
 * - **A heap ceiling AND a wall-clock kill.** The child runs with `--max-old-space-size` (`DOCUMENT_MEMORY_MB`) and the pool kills its process tree at `DOCUMENT_TIMEOUT_MS`. A heap limit does not bound
 *   the typed arrays of a decompression bomb and does not stop a CPU hang, so a PDF is also pre-scanned in the child (`pdf-extract.ts`); an out-of-memory abort and a kill are definite answers.
 * - **Concurrency 1.** Extractions are serialised here; further calls wait their turn.
 * - **Files, not lines.** The original is copied into an input file in a private directory under `workDir` (only its first `bytes` for a text kind), the result is read back from an output file; the
 *   directory is removed after every run, and `workDir` is swept by the pool's `start()` when it lives under the pool's scratch root.
 *
 * Outcomes are values. `retryable: false` is a property of the file (it is recorded and not retried); `retryable: true` (`crashed`, `unavailable`) is a failure of the process.
 */
export const DOCUMENT_TIMEOUT_MS = 60_000;
export const DOCUMENT_MEMORY_MB = 512;
/** The largest file a kind is read from; a text kind longer than its ceiling is read as a prefix (and the artifact says `truncated`). */
export const DOCUMENT_INPUT_LIMITS = { pdf: 100 * 1024 * 1024, html: 6 * 1024 * 1024, eml: 25 * 1024 * 1024, text: 8 * 1024 * 1024 } as const;
export const DOCUMENT_OUTPUT_MAX_BYTES = 24 * 1024 * 1024;

export type DocumentFailureReason = DocumentFailure | 'too-large' | 'timeout' | 'out-of-memory' | 'crashed' | 'unavailable';
export type ExtractableType = Exclude<DetectedType, { kind: 'no-text' } | { kind: 'unsupported' }>;

export type DocumentOutcome =
  | { ok: true; document: DocumentExtraction }
  | { ok: false; reason: DocumentFailureReason; retryable: boolean };

export interface DocumentRequest {
  /** Opens the original (or a range of it) as a byte stream. */
  open: (range?: BlobRange) => Promise<Readable>;
  size: number;
  type: ExtractableType;
  signal?: AbortSignal;
}

export type DocumentExtractor = (request: DocumentRequest) => Promise<DocumentOutcome>;

export interface DocumentExtractorOptions {
  workers: WorkerRunner;
  workDir: string;
  timeoutMs?: number;
  memoryLimitMb?: number;
  /** The worker kind to run (default `capture.extract-document`); specs substitute a misbehaving one. */
  kind?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const PAGE_FLAGS: ReadonlySet<string> = new Set(['text', 'awaiting-text-recognition', 'not-read', 'unreadable']);

function parseDocument(raw: unknown): DocumentExtraction | null {
  if (!isRecord(raw) || typeof raw['text'] !== 'string' || typeof raw['kind'] !== 'string') return null;
  const flags = raw['pageFlags'];
  const pageFlags = Array.isArray(flags) && flags.every((flag) => typeof flag === 'string' && PAGE_FLAGS.has(flag)) ? (flags as PdfPageFlag[]) : null;
  const pageCount = typeof raw['pageCount'] === 'number' && Number.isInteger(raw['pageCount']) ? raw['pageCount'] : null;
  return {
    kind: raw['kind'] as DocumentExtraction['kind'], text: raw['text'], title: stringOrNull(raw['title']), created: stringOrNull(raw['created']), modified: stringOrNull(raw['modified']),
    pageCount, pageFlags, truncated: raw['truncated'] === true, language: stringOrNull(raw['language']),
  };
}

export function createDocumentExtractor(options: DocumentExtractorOptions): DocumentExtractor {
  const timeoutMs = options.timeoutMs ?? DOCUMENT_TIMEOUT_MS;
  const memoryLimitMb = options.memoryLimitMb ?? DOCUMENT_MEMORY_MB;
  const kind = options.kind ?? DOCUMENT_WORKER_KIND;
  let tail: Promise<unknown> = Promise.resolve();
  let counter = 0;

  async function runOne(request: DocumentRequest): Promise<DocumentOutcome> {
    const { type } = request;
    const limit = type.kind === 'pdf' ? DOCUMENT_INPUT_LIMITS.pdf : type.kind === 'html' ? DOCUMENT_INPUT_LIMITS.html : type.kind === 'eml' ? DOCUMENT_INPUT_LIMITS.eml : DOCUMENT_INPUT_LIMITS.text;
    const prefixOnly = type.kind === 'markdown' || type.kind === 'text' || type.kind === 'code';
    if (request.size > limit && !prefixOnly) return { ok: false, reason: 'too-large', retryable: false };
    await mkdir(options.workDir, { recursive: true });
    const dir = await mkdtemp(path.join(options.workDir, 'd-'));
    counter += 1;
    try {
      const inputPath = path.join(dir, 'original.bin');
      const outputPath = path.join(dir, 'text.json');
      const fileTruncated = prefixOnly && request.size > limit;
      const stream = await request.open(fileTruncated ? { start: 0, end: limit - 1 } : undefined);
      await pipeline(stream, createWriteStream(inputPath, { flags: 'w' }));
      let outcome: Record<string, unknown> | undefined;
      try {
        const result = await options.workers.run(
          {
            jobId: `document-${process.pid}-${counter}`, kind, attempt: 1, timeoutMs, memoryLimitMb,
            payload: {
              inputPath, outputPath, kind: type.kind,
              ...(type.kind === 'pdf' ? {} : { encoding: type.encoding }),
              ...(type.kind === 'code' && type.language !== undefined ? { language: type.language } : {}),
              ...(fileTruncated ? { fileTruncated: true } : {}),
            },
          },
          request.signal === undefined ? {} : { signal: request.signal },
        );
        outcome = isRecord(result.data) ? result.data : undefined;
      } catch (error) {
        if (error instanceof WorkerJobError) {
          if (error.code === 'timeout') return { ok: false, reason: 'timeout', retryable: false };
          if (error.code === 'oom') return { ok: false, reason: 'out-of-memory', retryable: false };
        }
        return { ok: false, reason: 'crashed', retryable: true };
      }
      const verdict = outcome?.['outcome'];
      if (verdict === 'refused') {
        const reason = outcome?.['reason'];
        return { ok: false, reason: reason === 'encrypted' || reason === 'malformed' || reason === 'too-many-pages' || reason === 'too-complex' ? reason : 'too-complex', retryable: false };
      }
      if (verdict !== 'ok') return { ok: false, reason: 'crashed', retryable: true };
      if ((await stat(outputPath)).size > DOCUMENT_OUTPUT_MAX_BYTES) return { ok: false, reason: 'too-complex', retryable: false };
      const document = parseDocument(JSON.parse(await readFile(outputPath, 'utf8')) as unknown);
      return document === null ? { ok: false, reason: 'crashed', retryable: true } : { ok: true, document };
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
