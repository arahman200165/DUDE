import { readFile } from 'node:fs/promises';
import { PermanentJobError } from '../../queue/job-error.js';
import type { WorkerJobImplementation } from '../../workers/job-worker-host.js';
import { MAIL_INPUT_MAX_BYTES } from './mail-types.js';
import { DKIM_MAX_SIGNATURES, verifyDkimSignatures } from './dkim-verify.js';
import type { DkimSignatureVerdict } from './dkim-verify.js';

/**
 * The worker-side code of DKIM verification (32-SS3, Milestone 906 part A, PD-192): the worker job kind `mail.dkim`, registered in `workers/worker-job-handlers.ts`. Like `mail.parse` it is NOT
 * a queue kind: the Hub (`dkim-verifier.ts`) writes the raw message to an input file, starts this in a child process of the worker pool (an allowlisted environment, `--max-old-space-size`, a
 * wall-clock kill) and holds one of the SAME slots as the parser, so parsing and DKIM together never exceed the mail concurrency cap (DKIM adds about 170 MB of RSS on a 25 MiB message).
 *
 * **The child has no network.** The Hub looked the selector keys up already (with an injectable resolver and its own timeouts) and passes the answers in the payload; the child's resolver only
 * serves those answers. A key name the Hub did not fetch is "no such record", never a lookup. The answer is a small closed result (a result line is capped at 1 MiB and a message is not).
 */
export const DKIM_WORKER_KIND = 'mail.dkim';

/** What the Hub found for one key name: the TXT records, a definite absence, or a failure that may pass. */
export type DkimKeyAnswer = { records: string[] } | { error: 'absent' | 'temporary' };

export interface DkimWorkerPayload {
  inputPath: string;
  /** Lower-case key name (`<selector>._domainkey.<domain>`) to its answer. */
  keys: Record<string, DkimKeyAnswer>;
  /** The clock for `x=` expiry (epoch milliseconds). */
  now: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function parsePayload(payload: unknown): DkimWorkerPayload {
  if (!isRecord(payload) || typeof payload['inputPath'] !== 'string' || typeof payload['now'] !== 'number' || !isRecord(payload['keys'])) throw new PermanentJobError('The DKIM payload is incomplete.');
  const keys: Record<string, DkimKeyAnswer> = {};
  const entries = Object.entries(payload['keys']);
  if (entries.length > DKIM_MAX_SIGNATURES) throw new PermanentJobError('The DKIM payload names too many keys.');
  for (const [name, answer] of entries) {
    if (!isRecord(answer)) throw new PermanentJobError('The DKIM payload has a bad key answer.');
    if (Array.isArray(answer['records']) && answer['records'].every((record) => typeof record === 'string')) keys[name] = { records: answer['records'] as string[] };
    else if (answer['error'] === 'absent' || answer['error'] === 'temporary') keys[name] = { error: answer['error'] };
    else throw new PermanentJobError('The DKIM payload has a bad key answer.');
  }
  return { inputPath: payload['inputPath'], keys, now: payload['now'] };
}

export const dkimWorker: WorkerJobImplementation = async ({ payload }) => {
  const request = parsePayload(payload);
  const raw = await readFile(request.inputPath);
  if (raw.length > MAIL_INPUT_MAX_BYTES) return { summary: 'The message is too large.', data: { outcome: 'too-large' } };
  const signatures: DkimSignatureVerdict[] = await verifyDkimSignatures(raw, {
    now: request.now,
    resolveTxt: (name) => {
      const answer = Object.prototype.hasOwnProperty.call(request.keys, name.toLowerCase().replace(/\.$/, '')) ? request.keys[name.toLowerCase().replace(/\.$/, '')] : undefined;
      if (answer === undefined) return Promise.reject(Object.assign(new Error('absent'), { code: 'ENODATA' }));
      if ('records' in answer) return Promise.resolve(answer.records);
      return Promise.reject(Object.assign(new Error(answer.error), { code: answer.error === 'absent' ? 'ENOTFOUND' : 'ETIMEOUT' }));
    },
  });
  return {
    summary: 'The message signatures were checked.',
    data: { outcome: 'ok', signatures, rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)) },
  };
};
