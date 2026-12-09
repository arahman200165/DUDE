import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PermanentJobError } from '../../queue/job-error.js';
import type { WorkerJobImplementation } from '../../workers/job-worker-host.js';
import { parseRawMail } from './mail-raw-parse.js';
import { MAIL_INPUT_MAX_BYTES } from './mail-types.js';
import type { ParsedMail } from './mail-types.js';

/**
 * The worker-side code of mail parsing (32-SS3, Milestone 905, PD-192): the worker job kind `mail.parse`, registered in `workers/worker-job-handlers.ts`. The Hub (`mail-parser.ts`) writes the
 * raw RFC 822 message to an input file in a private work directory and starts this in a child process of the worker pool (an allowlisted environment, `--max-old-space-size`, a wall-clock kill).
 * The child has no database, no secret and no network policy of its own: it parses ONE message (`mail-raw-parse.ts`: `postal-mime` and ITS DEFAULT LIMITS, the HTML body through the allowlist
 * converter), and writes `mail.json` (a `ParsedMail` without attachment bytes) and one `att-<n>.bin` per attachment into the output directory. The answer is a small closed outcome, because a result
 * line is capped at 1 MiB and a message is not.
 *
 * A message the parser rejects is RETURNED as `{ outcome: 'unparseable' }`, never thrown: a throw is an unexpected failure the parent treats as retryable, and a retried bomb is still a bomb.
 */
export const MAIL_WORKER_KIND = 'mail.parse';
export const MAIL_JSON_FILE = 'mail.json';
export const mailAttachmentFile = (index: number): string => `att-${index}.bin`;

export interface MailWorkerPayload {
  inputPath: string;
  outputDir: string;
}

/** `mail.json`: a `ParsedMail` whose attachments name their byte files instead of holding bytes. */
export type StoredMail = Omit<ParsedMail, 'attachments'> & { attachments: Array<Omit<ParsedMail['attachments'][number], 'content'> & { file: string }> };

function parsePayload(payload: unknown): MailWorkerPayload {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new PermanentJobError('The mail payload must be an object.');
  const p = payload as Record<string, unknown>;
  if (typeof p['inputPath'] !== 'string' || typeof p['outputDir'] !== 'string') throw new PermanentJobError('The mail payload is incomplete.');
  return { inputPath: p['inputPath'], outputDir: p['outputDir'] };
}

export const mailParseWorker: WorkerJobImplementation = async ({ payload }) => {
  const request = parsePayload(payload);
  const raw = await readFile(request.inputPath);
  if (raw.length > MAIL_INPUT_MAX_BYTES) return { summary: 'The message is too large.', data: { outcome: 'too-large' } };
  const parsed = await parseRawMail(raw);
  if (!parsed.ok) {
    if (parsed.reason === 'too-large') return { summary: 'The message is too large.', data: { outcome: 'too-large' } };
    return { summary: 'The message was not parsed.', data: { outcome: 'unparseable', detail: parsed.detail } };
  }
  const { attachments, ...rest } = parsed.mail;
  const mail: StoredMail = {
    ...rest,
    attachments: attachments.map(({ content: _content, ...meta }, index) => ({ ...meta, file: mailAttachmentFile(index) })),
  };
  for (const [index, attachment] of attachments.entries()) await writeFile(path.join(request.outputDir, mailAttachmentFile(index)), attachment.content, { flag: 'w' });
  await writeFile(path.join(request.outputDir, MAIL_JSON_FILE), JSON.stringify(mail), { encoding: 'utf8', flag: 'w' });
  return { summary: 'The message was parsed.', data: { outcome: 'ok', attachments: attachments.length } };
};
