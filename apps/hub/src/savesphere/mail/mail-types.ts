/**
 * The shapes of the mail pipeline (32-SS3, Milestone 905, PD-192). `ParsedMail` is what the mail worker returns: plain, serialisable data (no class instance, no stream), so it
 * crosses the process boundary as JSON plus one file per attachment (a result line is capped at 1 MiB and a message is not).
 */
export interface MailAddress {
  name: string;
  address: string;
}

export interface ParsedMailAttachment {
  filename: string | null;
  /** Lower-case media type as the message sent it, not validated. */
  mimeType: string;
  /** The Content-ID with its angle brackets and case removed (what an HTML `cid:` reference names), or null. */
  contentId: string | null;
  disposition: string | null;
  size: number;
  /** SHA-256 hex of the bytes, computed in the worker (a `cid:` image link in the Markdown already names it). */
  sha256: string;
  content: Uint8Array;
}

export interface ParsedMailHeader {
  key: string;
  value: string;
}

/**
 * The body as the worker converted it. `markdown` came from the allowlist converter (`processing/html-to-markdown.ts`): text and Markdown syntax only, never HTML. `plain` is text with no
 * Markdown reading at all (the text part, used when there is no HTML or the HTML could not be converted). `empty` is a message with no readable body.
 */
export type MailBody =
  | { kind: 'markdown'; value: string }
  | { kind: 'plain'; value: string }
  | { kind: 'empty'; value: '' };

export interface ParsedMail {
  from: MailAddress | null;
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  /** ISO-8601 UTC when the Date header parsed, else null (the raw header text is never trusted as a date). */
  date: string | null;
  /** The normalized Message-ID (`message-id.ts`), or null when the message has none. */
  messageId: string | null;
  inReplyTo: string | null;
  /** Normalized, oldest first, no duplicates. */
  references: string[];
  /** The text part, clipped to `MAIL_TEXT_MAX_CHARS`. */
  text: string | null;
  /** The HTML part, clipped to `MAIL_HTML_MAX_CHARS` (it is only ever converted to Markdown, never stored or shown). */
  html: string | null;
  body: MailBody;
  /** `converted` (HTML became Markdown), `skipped` (there was HTML the converter refused: pre-scan, size or element count), `none` (no HTML part). */
  htmlState: 'converted' | 'skipped' | 'none';
  attachments: ParsedMailAttachment[];
  /** The few headers a later step needs (DKIM signatures, the From family, the list id); never the whole header block. */
  headers: ParsedMailHeader[];
}

export type MailParseFailure = 'unparseable' | 'too-large' | 'timeout' | 'out-of-memory' | 'crashed' | 'unavailable';

export type MailParseOutcome =
  | { ok: true; mail: ParsedMail }
  /** `retryable: false` is a property of the message (a bomb is still a bomb on a second try); `true` is a failure of the process. */
  | { ok: false; reason: MailParseFailure; retryable: boolean; detail?: string };

/** The input ceiling checked BEFORE a worker starts: Cloudflare Email Routing's own maximum (PD-192). */
export const MAIL_INPUT_MAX_BYTES = 25 * 1024 * 1024;
/** Wall-clock limit of one parse, enforced by the parent (PD-192). */
export const MAIL_PARSE_TIMEOUT_MS = 15_000;
/** Heap ceiling of the worker. It bounds V8 memory only (attachment bytes are off-heap); the input cap and the concurrency cap are the real memory guard. */
export const MAIL_WORKER_MEMORY_MB = 256;
/** How many mail workers run at once (PD-192: 1 or 2; a parse costs about 120 to 145 MB of RSS on a 25 MiB message). */
export const MAIL_WORKER_CONCURRENCY = 2;
/** The largest HTML part the converter builds a DOM for; a bigger one falls back to the text part. */
export const MAIL_HTML_MAX_CHARS = 5 * 1024 * 1024;
export const MAIL_TEXT_MAX_CHARS = 4 * 1024 * 1024;

/** A mail attachment bigger than this is not stored (it is recorded as skipped); the raw message holds it anyway. */
export const MAIL_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
/** At most this many of one message's attachments are stored; the rest are recorded as skipped. */
export const MAIL_ATTACHMENTS_PER_MESSAGE_MAX = 50;

/** The one place that decides which attachments of a message are stored, so the worker (which writes `cid:` image links) and the service (which stores) agree. */
export function storableAttachmentFlags(attachments: ReadonlyArray<{ size: number }>): boolean[] {
  let kept = 0;
  return attachments.map((attachment) => {
    if (attachment.size > MAIL_ATTACHMENT_MAX_BYTES || kept >= MAIL_ATTACHMENTS_PER_MESSAGE_MAX) return false;
    kept += 1;
    return true;
  });
}

/** Where an attachment is served from (`GET /blobs/:sha`, PD-182 links point here). */
export const mailBlobHref = (sha256: string): string => `/api/v1/savesphere/blobs/${sha256}`;
