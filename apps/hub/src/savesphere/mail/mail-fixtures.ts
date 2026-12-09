import type { ParsedMail, ParsedMailAttachment } from './mail-types.js';

/**
 * Spec helpers of the mail pipeline (Milestone 905): synthetic RFC 822 messages for the real parser, and `ParsedMail` literals for the capture service. Never imported by production code, and
 * never real mail.
 */
const CRLF = '\r\n';

/** A 67-byte 1x1 PNG, enough to be a real image attachment. */
export const PNG_BYTES = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));

export interface HeaderFields {
  from?: string;
  to?: string;
  subject?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  date?: string;
}

const headers = (f: HeaderFields): string => [
  `From: ${f.from ?? 'Alice Example <alice@example.test>'}`,
  `To: ${f.to ?? 'save@dude.example.test'}`,
  `Subject: ${f.subject ?? 'Hello'}`,
  ...(f.messageId === undefined ? [] : [`Message-ID: ${f.messageId}`]),
  ...(f.inReplyTo === undefined ? [] : [`In-Reply-To: ${f.inReplyTo}`]),
  ...(f.references === undefined ? [] : [`References: ${f.references}`]),
  `Date: ${f.date ?? 'Tue, 08 Dec 2026 10:00:00 +0000'}`,
  'MIME-Version: 1.0',
].join(CRLF);

const b64 = (bytes: Uint8Array): string => (Buffer.from(bytes).toString('base64').match(/.{1,76}/g) ?? []).join(CRLF);
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

export const textMessage = (text: string, f: HeaderFields = {}): Uint8Array =>
  bytesOf(`${headers(f)}${CRLF}Content-Type: text/plain; charset=utf-8${CRLF}Content-Transfer-Encoding: 8bit${CRLF}${CRLF}${text}${CRLF}`);

export const htmlMessage = (html: string, f: HeaderFields = {}): Uint8Array =>
  bytesOf(`${headers(f)}${CRLF}Content-Type: text/html; charset=utf-8${CRLF}Content-Transfer-Encoding: 8bit${CRLF}${CRLF}${html}${CRLF}`);

/** multipart/alternative with a text part and an HTML part, optionally with file attachments (multipart/mixed around it) and cid images (multipart/related around the HTML). */
export function multipartMessage(options: {
  text?: string;
  html?: string;
  files?: Array<{ name: string; type: string; bytes: Uint8Array }>;
  inline?: Array<{ cid: string; name: string; type: string; bytes: Uint8Array }>;
  fields?: HeaderFields;
}): Uint8Array {
  const text = options.text ?? 'plain text version';
  const html = options.html ?? '<p>html version</p>';
  const alt = `alt-${text.length}`;
  const rel = 'rel-1';
  const mixed = 'mixed-1';
  let htmlBlock = `--${alt}${CRLF}Content-Type: text/html; charset=utf-8${CRLF}Content-Transfer-Encoding: 8bit${CRLF}${CRLF}${html}${CRLF}`;
  if ((options.inline ?? []).length > 0) {
    htmlBlock = `--${alt}${CRLF}Content-Type: multipart/related; boundary="${rel}"${CRLF}${CRLF}`
      + `--${rel}${CRLF}Content-Type: text/html; charset=utf-8${CRLF}Content-Transfer-Encoding: 8bit${CRLF}${CRLF}${html}${CRLF}`
      + (options.inline ?? []).map((part) => `--${rel}${CRLF}Content-Type: ${part.type}; name="${part.name}"${CRLF}Content-Transfer-Encoding: base64${CRLF}Content-ID: <${part.cid}>${CRLF}Content-Disposition: inline; filename="${part.name}"${CRLF}${CRLF}${b64(part.bytes)}${CRLF}`).join('')
      + `--${rel}--${CRLF}`;
  }
  const alternative = `Content-Type: multipart/alternative; boundary="${alt}"${CRLF}${CRLF}--${alt}${CRLF}Content-Type: text/plain; charset=utf-8${CRLF}Content-Transfer-Encoding: 8bit${CRLF}${CRLF}${text}${CRLF}${htmlBlock}--${alt}--${CRLF}`;
  const files = options.files ?? [];
  if (files.length === 0) return bytesOf(`${headers(options.fields ?? {})}${CRLF}${alternative}`);
  const body = `Content-Type: multipart/mixed; boundary="${mixed}"${CRLF}${CRLF}--${mixed}${CRLF}${alternative}`
    + files.map((file) => `--${mixed}${CRLF}Content-Type: ${file.type}; name="${file.name}"${CRLF}Content-Transfer-Encoding: base64${CRLF}Content-Disposition: attachment; filename="${file.name}"${CRLF}${CRLF}${b64(file.bytes)}${CRLF}`).join('')
    + `--${mixed}--${CRLF}`;
  return bytesOf(`${headers(options.fields ?? {})}${CRLF}${body}`);
}

/** A message nested `depth` multiparts deep: over postal-mime's default (256) the parser rejects it with `EMAXNESTINGDEPTH`. */
export function nestedBomb(depth: number): Uint8Array {
  let body = `Content-Type: text/plain${CRLF}${CRLF}deep${CRLF}`;
  for (let level = depth; level >= 1; level -= 1) body = `Content-Type: multipart/mixed; boundary="b${level}"${CRLF}${CRLF}--b${level}${CRLF}${body}--b${level}--${CRLF}`;
  return bytesOf(`${headers({ messageId: '<bomb@example.test>' })}${CRLF}${body}`);
}

export function parsedAttachment(partial: Partial<ParsedMailAttachment> & { content: Uint8Array; sha256: string }): ParsedMailAttachment {
  return {
    filename: 'file.txt', mimeType: 'text/plain', contentId: null, disposition: 'attachment', size: partial.content.byteLength, ...partial,
  };
}

/** A `ParsedMail` literal with sensible defaults. */
export function parsedMail(partial: Partial<ParsedMail> = {}): ParsedMail {
  return {
    from: { name: 'Alice Example', address: 'alice@example.test' }, to: [{ name: '', address: 'save@dude.example.test' }], cc: [], subject: 'Hello',
    date: '2026-12-08T10:00:00.000Z', messageId: 'a1@example.test', inReplyTo: null, references: [], text: 'hi there', html: null,
    body: { kind: 'plain', value: 'hi there' }, htmlState: 'none', attachments: [], headers: [], ...partial,
  };
}

/** A fake raw message for a `ParsedMail` (the service stores the bytes as the `.eml`; they are not parsed here). */
export const rawFor = (mail: ParsedMail): Uint8Array => bytesOf(`Message-ID: <${mail.messageId ?? 'none'}>${CRLF}Subject: ${mail.subject}${CRLF}${CRLF}${mail.text ?? ''}${CRLF}`);
