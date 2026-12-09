import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PermanentJobError } from '../../queue/job-error.js';
import type { WorkerJobImplementation } from '../../workers/job-worker-host.js';
import type { CidImage } from '../processing/html-to-markdown.js';
import { mailBodyOf } from './mail-body.js';
import { MAIL_HTML_MAX_CHARS, MAIL_INPUT_MAX_BYTES, MAIL_TEXT_MAX_CHARS, mailBlobHref, storableAttachmentFlags } from './mail-types.js';
import type { MailAddress, ParsedMail, ParsedMailHeader } from './mail-types.js';
import { normalizeMessageId, parseMessageIdList } from './message-id.js';

/**
 * The worker-side code of mail parsing (32-SS3, Milestone 905, PD-192): the worker job kind `mail.parse`, registered in `workers/worker-job-handlers.ts`. The Hub (`mail-parser.ts`) writes the
 * raw RFC 822 message to an input file in a private work directory and starts this in a child process of the worker pool (an allowlisted environment, `--max-old-space-size`, a wall-clock kill).
 * The child has no database, no secret and no network policy of its own: it parses ONE message with `postal-mime` and ITS DEFAULT LIMITS (nesting depth, header size, part count), converts
 * the HTML body through the allowlist converter, and writes `mail.json` (a `ParsedMail` without attachment bytes) and one `att-<n>.bin` per attachment into the output directory. The answer
 * is a small closed outcome, because a result line is capped at 1 MiB and a message is not.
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

const CONTROL = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]+/g;
const clip = (value: string, max: number): string => (value.length > max ? value.slice(0, max) : value);
const clean = (value: unknown, max: number): string => (typeof value === 'string' ? clip(value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim(), max) : '');

interface RawMailbox { name?: string; address?: string; group?: RawMailbox[] }

function mailboxes(list: readonly RawMailbox[] | RawMailbox | undefined): MailAddress[] {
  const out: MailAddress[] = [];
  const visit = (entry: RawMailbox): void => {
    if (Array.isArray(entry.group)) { for (const member of entry.group) visit(member); return; }
    const address = clean(entry.address, 320).toLowerCase();
    if (address.length > 0 && out.length < 200) out.push({ name: clean(entry.name, 200), address });
  };
  if (list === undefined) return out;
  for (const entry of Array.isArray(list) ? list : [list as RawMailbox]) visit(entry);
  return out;
}

/** An ISO instant when the Date header parsed, else null (the parser hands back the raw header text when it does not). */
function isoDate(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) || ms < Date.UTC(1970, 0, 1) || ms > Date.UTC(2200, 0, 1) ? null : new Date(ms).toISOString();
}

const KEPT_HEADERS: ReadonlySet<string> = new Set(['dkim-signature', 'from', 'sender', 'reply-to', 'return-path', 'list-id', 'delivered-to']);

function attachmentBytes(content: unknown): Buffer {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof ArrayBuffer) return Buffer.from(content);
  if (ArrayBuffer.isView(content)) return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  return Buffer.alloc(0);
}

const contentIdOf = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const id = value.trim().replace(/^<|>$/g, '').trim().toLowerCase();
  return id.length === 0 || id.length > 512 ? null : id;
};

export const mailParseWorker: WorkerJobImplementation = async ({ payload }) => {
  const request = parsePayload(payload);
  const raw = await readFile(request.inputPath);
  if (raw.length > MAIL_INPUT_MAX_BYTES) return { summary: 'The message is too large.', data: { outcome: 'too-large' } };
  // Loaded here, not at the top of the module: the Hub process imports `worker-job-handlers.ts` and must not pay for (or hold) the MIME parser or the DOM library.
  const { default: PostalMime } = await import('postal-mime');
  let email: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    email = await PostalMime.parse(raw);
  } catch (error) {
    const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? String((error as { code: string }).code) : 'parse';
    return { summary: 'The message was not parsed.', data: { outcome: 'unparseable', detail: code.slice(0, 40) } };
  }

  const attachments = email.attachments.map((attachment) => {
    const bytes = attachmentBytes(attachment.content);
    return {
      filename: typeof attachment.filename === 'string' && attachment.filename.length > 0 ? clean(attachment.filename, 255) || null : null,
      mimeType: clean(attachment.mimeType, 127).toLowerCase() || 'application/octet-stream',
      contentId: contentIdOf(attachment.contentId),
      disposition: typeof attachment.disposition === 'string' ? clean(attachment.disposition, 40).toLowerCase() || null : null,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes,
    };
  });

  // The inline images the service will store (the same predicate it uses): only those get a link, so a link never points at an attachment that was skipped.
  const flags = storableAttachmentFlags(attachments);
  const cidImages = new Map<string, CidImage>();
  attachments.forEach((attachment, index) => {
    if (flags[index] === true && attachment.contentId !== null && attachment.mimeType.startsWith('image/') && !cidImages.has(attachment.contentId)) {
      cidImages.set(attachment.contentId, { href: mailBlobHref(attachment.sha256), name: attachment.filename ?? 'image' });
    }
  });

  const html = typeof email.html === 'string' && email.html.length > 0 ? clip(email.html, MAIL_HTML_MAX_CHARS) : null;
  const text = typeof email.text === 'string' && email.text.length > 0 ? clip(email.text, MAIL_TEXT_MAX_CHARS) : null;
  const { body, htmlState } = await mailBodyOf({ html, text, cidImages });

  const from = mailboxes(email.from as RawMailbox | undefined)[0] ?? null;
  const headers: ParsedMailHeader[] = email.headers.filter((header) => KEPT_HEADERS.has(header.key)).slice(0, 40).map((header) => ({ key: header.key, value: clip(header.value, 4000) }));
  const mail: StoredMail = {
    from,
    to: mailboxes(email.to as RawMailbox[] | undefined),
    cc: mailboxes(email.cc as RawMailbox[] | undefined),
    subject: clean(email.subject, 1000),
    date: isoDate(email.date),
    messageId: normalizeMessageId(email.messageId),
    inReplyTo: normalizeMessageId(email.inReplyTo),
    references: parseMessageIdList(email.references),
    text,
    html,
    body,
    htmlState,
    attachments: attachments.map((a, index) => ({ filename: a.filename, mimeType: a.mimeType, contentId: a.contentId, disposition: a.disposition, size: a.size, sha256: a.sha256, file: mailAttachmentFile(index) })),
    headers,
  };
  for (const [index, attachment] of attachments.entries()) await writeFile(path.join(request.outputDir, mailAttachmentFile(index)), attachment.bytes, { flag: 'w' });
  await writeFile(path.join(request.outputDir, MAIL_JSON_FILE), JSON.stringify(mail), { encoding: 'utf8', flag: 'w' });
  return { summary: 'The message was parsed.', data: { outcome: 'ok', attachments: attachments.length } };
};
