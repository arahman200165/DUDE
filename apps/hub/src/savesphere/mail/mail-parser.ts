import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { WorkerJobError } from '../../workers/worker-pool.js';
import type { WorkerRunner } from '../../workers/worker-pool.js';
import { MAIL_JSON_FILE, MAIL_WORKER_KIND } from './mail-worker.js';
import { createMailSlots } from './mail-slots.js';
import type { MailSlots } from './mail-slots.js';
import type { StoredMail } from './mail-worker.js';
import {
  MAIL_INPUT_MAX_BYTES, MAIL_PARSE_TIMEOUT_MS, MAIL_WORKER_CONCURRENCY, MAIL_WORKER_MEMORY_MB,
} from './mail-types.js';
import type { MailParseOutcome, ParsedMail } from './mail-types.js';

/**
 * The Hub side of mail parsing (32-SS3, Milestone 905, PD-192): ONE message per worker job, in a CHILD PROCESS of the worker pool, never in the Hub.
 *
 * - **Input cap first.** A message over 25 MiB (`MAIL_INPUT_MAX_BYTES`) is refused here, BEFORE a file is written or a worker starts (`too-large`).
 * - **A wall-clock kill AND a heap ceiling.** The worker runs with `--max-old-space-size` and the pool kills its process tree when `MAIL_PARSE_TIMEOUT_MS` (15 s) passes. The heap limit does
 *   not bound attachment bytes (they are off-heap), so the real memory guard is the input cap and the concurrency cap together.
 * - **Concurrency 2** (`MAIL_WORKER_CONCURRENCY`, configurable): a parse costs about 120 to 145 MB of RSS on a 25 MiB message, so further calls wait for a free slot, in order.
 * - **Files, not lines.** The raw message goes to an input file in a private directory under `workDir`; the result comes back as `mail.json` and one byte file per attachment. The directory is
 *   removed after every run.
 *
 * Outcomes are values. `retryable: false` is a property of the message (`unparseable`, `too-large`, `timeout`, `out-of-memory`): the caller audits a drop and never retries it. `retryable: true`
 * (`crashed`, `unavailable`) is a failure of the process.
 */
export type MailParser = (raw: Uint8Array, options?: { signal?: AbortSignal }) => Promise<MailParseOutcome>;

export interface MailParserOptions {
  /** The worker pool (production: the queue's pool; specs: a pool that spawns a test bundle). */
  workers: WorkerRunner;
  /** A directory the parser may create private per-run directories in. */
  workDir: string;
  timeoutMs?: number;
  memoryLimitMb?: number;
  concurrency?: number;
  /** The slots to take (Milestone 906): share ONE `createMailSlots` with the DKIM verifier so the concurrency cap holds for both. Overrides `concurrency`. */
  slots?: MailSlots;
  /** The worker kind to run (default `mail.parse`); specs substitute a misbehaving one. */
  kind?: string;
  /** Replaces the input cap (specs). */
  inputMaxBytes?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function isStoredMail(value: unknown): value is StoredMail {
  return isRecord(value) && Array.isArray(value['attachments']) && Array.isArray(value['references']) && isRecord(value['body']) && typeof value['subject'] === 'string';
}

export function createMailParser(options: MailParserOptions): MailParser {
  const timeoutMs = options.timeoutMs ?? MAIL_PARSE_TIMEOUT_MS;
  const memoryLimitMb = options.memoryLimitMb ?? MAIL_WORKER_MEMORY_MB;
  const kind = options.kind ?? MAIL_WORKER_KIND;
  const inputMax = options.inputMaxBytes ?? MAIL_INPUT_MAX_BYTES;
  const slots = options.slots ?? createMailSlots(options.concurrency ?? MAIL_WORKER_CONCURRENCY);
  let counter = 0;
  const acquire = (): Promise<void> => slots.acquire();
  const release = (): void => slots.release();

  async function runOne(raw: Uint8Array, signal: AbortSignal | undefined): Promise<MailParseOutcome> {
    await mkdir(options.workDir, { recursive: true });
    const dir = await mkdtemp(path.join(options.workDir, 'm-'));
    counter += 1;
    try {
      const inputPath = path.join(dir, 'message.eml');
      const outputDir = path.join(dir, 'out');
      await mkdir(outputDir);
      await writeFile(inputPath, raw);
      let outcome: Record<string, unknown> | undefined;
      try {
        const result = await options.workers.run(
          { jobId: `mail-${process.pid}-${counter}`, kind, attempt: 1, timeoutMs, memoryLimitMb, payload: { inputPath, outputDir } },
          signal === undefined ? {} : { signal },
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
      if (verdict === 'unparseable') return { ok: false, reason: 'unparseable', retryable: false, ...(typeof outcome?.['detail'] === 'string' ? { detail: outcome['detail'] } : {}) };
      if (verdict === 'too-large') return { ok: false, reason: 'too-large', retryable: false };
      if (verdict !== 'ok') return { ok: false, reason: 'crashed', retryable: true };
      const stored: unknown = JSON.parse(await readFile(path.join(outputDir, MAIL_JSON_FILE), 'utf8'));
      if (!isStoredMail(stored)) return { ok: false, reason: 'crashed', retryable: true };
      const attachments: ParsedMail['attachments'] = [];
      for (const attachment of stored.attachments) {
        const file = path.join(outputDir, path.basename(attachment.file));
        if ((await stat(file)).size !== attachment.size) return { ok: false, reason: 'crashed', retryable: true };
        attachments.push({
          filename: attachment.filename, mimeType: attachment.mimeType, contentId: attachment.contentId, disposition: attachment.disposition, size: attachment.size, sha256: attachment.sha256,
          content: await readFile(file),
        });
      }
      return { ok: true, mail: { ...stored, attachments } };
    } catch {
      return { ok: false, reason: 'crashed', retryable: true };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return async (raw, runOptions = {}) => {
    // The cap is checked before anything is written or started.
    if (raw.byteLength > inputMax) return { ok: false, reason: 'too-large', retryable: false };
    const aborted = (): boolean => runOptions.signal?.aborted === true;
    if (aborted()) return { ok: false, reason: 'unavailable', retryable: true };
    await acquire();
    try {
      return aborted() ? { ok: false, reason: 'unavailable', retryable: true } : await runOne(raw, runOptions.signal);
    } finally {
      release();
    }
  };
}
