import { TITLE_MAX_LENGTH } from '@dude-devtools/savesphere';
import { markdownToIR, plainTextToIR } from '@dude-devtools/savesphere-doc/markdown-to-doc';
import type { Block } from '@dude-devtools/savesphere-doc/markdown-to-doc';
import { escapeMarkdown } from '../processing/html-to-markdown.js';
import { mailBlobHref } from './mail-types.js';
import type { MailAddress, MailBody, ParsedMail } from './mail-types.js';

/**
 * One message as a section of its thread's note (32-SS3, Milestone 905, PD-182, PD-192, PD-204): a heading with the sender, the date and the subject (plain text, never read as Markdown), then
 * the body, then the attachments. Pure functions over `ParsedMail`.
 *
 * The body comes in three build modes, tried in order until the result fits the note-size rule (PD-204: a Markdown source over 2 MiB, or a built state the caller finds too big, is not built):
 * `markdown` (the converter's Markdown, or the text part as plain paragraphs), `plain` (the body's own text as plain paragraphs: about one byte of state per byte and no formatting), `stub` (one
 * line saying the body is too large to show; the raw message is attached, so nothing is lost).
 */
export type SectionMode = 'markdown' | 'plain' | 'stub';
export const SECTION_MODES: readonly SectionMode[] = ['markdown', 'plain', 'stub'];

/** What the service did with one attachment, for the section's list. */
export type AttachmentLine =
  | { stored: true; name: string; size: number; sha256: string }
  | { stored: false; name: string; size: number; reason: 'too-large' | 'too-many' | 'item-full' | 'failed' };

const REPLY_PREFIX = /^\s*(?:(?:re|fwd?|aw|sv|antw|wg|tr|rv)\s*(?:\[\d+\])?\s*:\s*)+/i;

/** A note title from a subject: the reply and forward prefixes go (the thread's first message may itself be a reply), the result is clipped, an empty subject is "No subject". */
export function mailTitleOf(subject: string): string {
  const stripped = subject.replace(REPLY_PREFIX, '').replace(/\s+/g, ' ').trim();
  const text = stripped.length > 0 ? stripped : subject.replace(/\s+/g, ' ').trim();
  if (text.length === 0) return 'No subject';
  const chars = Array.from(text);
  return chars.length <= TITLE_MAX_LENGTH ? text : `${chars.slice(0, TITLE_MAX_LENGTH - 1).join('').trimEnd()}…`;
}

export function formatAddress(address: MailAddress | null): string {
  if (address === null) return 'Unknown sender';
  return address.name.length > 0 && address.name.toLowerCase() !== address.address ? `${address.name} <${address.address}>` : address.address;
}

/** The heading line of a section: sender, date and subject. Plain text. */
export function sectionHeading(mail: Pick<ParsedMail, 'from' | 'date' | 'subject'>, receivedAt: string): string {
  const when = (mail.date ?? receivedAt).replace('T', ' ').replace(/:\d\d(?:\.\d+)?Z$/, ' UTC');
  const subject = mail.subject.length > 0 ? mail.subject : 'No subject';
  const line = `${formatAddress(mail.from)} · ${when} · ${subject}`;
  return Array.from(line).length > 300 ? `${Array.from(line).slice(0, 299).join('')}…` : line;
}

const humanSize = (bytes: number): string => (bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : bytes >= 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${bytes} B`);

const SKIP_REASON: Record<Extract<AttachmentLine, { stored: false }>['reason'], string> = {
  'too-large': 'not saved, too large', 'too-many': 'not saved, too many attachments', 'item-full': 'not saved, this note holds as many files as it may', failed: 'not saved',
};

/**
 * The attachments of a message as Markdown the note renders: a link to each stored attachment (an image already linked from the body is left out) and a plain line for each skipped one.
 * Names are escaped, so a file named `[x](javascript:...)` is text. Empty string when there is nothing to list.
 */
export function attachmentsMarkdown(lines: readonly AttachmentLine[], body: MailBody): string {
  const rows: string[] = [];
  for (const line of lines) {
    if (line.stored) {
      const href = mailBlobHref(line.sha256);
      if (body.kind === 'markdown' && body.value.includes(`](${href})`)) continue;
      rows.push(`- [${escapeMarkdown(line.name)}](${href}) (${humanSize(line.size)})`);
    } else {
      rows.push(`- ${escapeMarkdown(line.name)} (${humanSize(line.size)}, ${SKIP_REASON[line.reason]})`);
    }
  }
  return rows.length === 0 ? '' : `Attachments\n\n${rows.join('\n')}\n`;
}

export interface SectionInput {
  mail: ParsedMail;
  /** When the Hub received the message (ISO), the date shown when the Date header is missing or unreadable. */
  receivedAt: string;
  attachments: readonly AttachmentLine[];
  /** Notes the service adds (for example that a body was too large). */
  notes?: readonly string[];
}

const SOURCE_MAX_BYTES = 2 * 1024 * 1024;

/** The blocks of one section in `mode`; `null` when this mode cannot be built from this body (the source is over the PD-204 pre-filter), so the caller tries the next. */
export function sectionBlocks(input: SectionInput, mode: SectionMode): Block[] | null {
  const { mail, attachments } = input;
  const blocks: Block[] = [{ type: 'heading', attrs: { level: 2 }, inline: [{ t: 'text', s: sectionHeading(mail, input.receivedAt), m: {} }] }];
  const body = mail.body;
  if (mode === 'stub') {
    blocks.push(...plainTextToIR('The message body is too large to show in this note. The original message is attached.'));
  } else if (body.kind !== 'empty') {
    if (Buffer.byteLength(body.value, 'utf8') > SOURCE_MAX_BYTES) return null;
    if (mode === 'markdown' && body.kind === 'markdown') {
      // The converter's own Markdown. Soft line breaks stay line breaks, front matter and a trailing block id are never read (the text is untrusted).
      blocks.push(...markdownToIR(body.value, { softBreaks: 'break', frontMatter: 'keep', blockIdSuffix: false }).blocks);
    } else {
      blocks.push(...plainTextToIR(body.value));
    }
  }
  const footer = attachmentsMarkdown(attachments, body);
  if (footer.length > 0) blocks.push(...markdownToIR(footer, { softBreaks: 'break', frontMatter: 'keep', blockIdSuffix: false }).blocks);
  for (const note of input.notes ?? []) blocks.push(...plainTextToIR(note));
  return blocks;
}
