import { ATTACHMENTS_PER_ITEM_MAX } from '@dude-devtools/savesphere';
import { ArchiveRefusedError } from '../../import-archive.js';
import type { ArchiveEntry, ImportArchive } from '../../import-archive.js';
import type { ImporterContext, ImporterPlugin, StagedAttachmentInput } from '../../importer-types.js';
import { parseRawMail } from '../../../mail/mail-raw-parse.js';
import { attachmentsMarkdown, mailTitleOf, sectionHeading } from '../../../mail/mail-section.js';
import type { AttachmentLine } from '../../../mail/mail-section.js';
import { MAIL_INPUT_MAX_BYTES, storableAttachmentFlags } from '../../../mail/mail-types.js';
import type { ParsedMail } from '../../../mail/mail-types.js';
import { relatedMessageIds, syntheticMessageId, threadKeyOf } from '../../../mail/message-id.js';
import { attachmentMediaType, escapeInlineMarkdown, plainTextToMarkdown, safeFileName, sha256Hex } from '../import-text.js';
import { MAIL_IMPORT_KIND } from './mail-held.js';
import { splitMbox } from './mbox-split.js';

/**
 * The mbox and eml importer (32-SS3, Milestone 915, PD-197 importer 8, PD-192, PD-182, PD-204). It accepts ONE `.mbox` file (streamed, split on `From ` lines, mboxo and mboxrd unescaping), ONE `.eml` file, or a
 * ZIP of `.eml` and `.mbox` files, and turns every message into the same thing the mail capture service (`mail-capture-service.ts`) makes of a forwarded message, reusing the mail pipeline instead of
 * re-implementing any of it:
 *
 * - **Parsing** is `parseRawMail` (`mail/mail-raw-parse.ts`, the function the mail worker runs): `postal-mime` with its default limits, the HTML part through the allowlist converter, normalised Message-ID,
 *   In-Reply-To and References. It runs here because the whole import already runs in the memory-limited parse worker. A message over 25 MiB (`MAIL_INPUT_MAX_BYTES`), one the parser rejects, a duplicate of
 *   a Message-ID already read, or one past the message-count cap is ONE warning (`message-too-large`, `message-unparseable`, `duplicate-source-id`, `message-limit`) and never ends the run; the warning
 *   carries a short hash of the message, never a header or any text.
 * - **Threads** are grouped inside the archive by `References` and `In-Reply-To` (`message-id.ts`, never by subject): messages that name a common id join one group. A group is ONE staged `note`: its
 *   sections (`## <sender> · <date> · <subject>`, then the body, then an attachment list, the same Markdown the pipeline's `mail-section.ts` builds, oldest first) and, as attachments, the raw
 *   `.eml` of every message and every mail attachment. Inline `cid:` images are `[image: name]` links to their attachments (PD-182). No authentication verdict is made: the owner provided the file.
 * - **Identity.** The source id is the thread key (`threadKeyOf` of the group's oldest message: the root Message-ID, so a lone message's source id IS its Message-ID; a message without one gets the hash id of
 *   its bytes). A re-run is a no-op, a re-export that adds replies is a new version of the same note. A thread whose Message-IDs are ALL already held by one live note that the mail pipeline captured is
 *   adopted instead of copied (`mail-held.ts`; `source_meta.messageIds` carries the ids).
 * - **Memory.** Groups are held until the archive ends (a later message can join one). Raw bytes and attachments of held messages are bounded by `retainMaxBytes` (384 MiB); past it the oldest groups are
 *   emitted early and a later reply to one becomes its own note (`<key>~2`, warning `thread-split`).
 * - **Size.** A message body over 2 MiB becomes a one-line stub (the `.eml` is attached, nothing is lost); a thread past the item byte limit stubs its later bodies; the framework's PD-204 rule then applies to
 *   the whole note.
 */
export interface MailImportLimits {
  /** Messages read from one run (more are ignored with `message-limit`). */
  maxMessages: number;
  /** Bytes of one message (the pipeline's 25 MiB). */
  messageMaxBytes: number;
  /** Bytes of raw messages and attachments held while the archive is read. */
  retainMaxBytes: number;
  /** Bytes of one message's body shown in a section. */
  bodyMaxBytes: number;
}

export const MAIL_IMPORT_DEFAULT_LIMITS: Readonly<MailImportLimits> = {
  maxMessages: 100_000,
  messageMaxBytes: MAIL_INPUT_MAX_BYTES,
  retainMaxBytes: 384 * 1024 * 1024,
  bodyMaxBytes: 2 * 1024 * 1024,
};

const MESSAGE_IDS_META_MAX_CHARS = 8000;
const SOURCE_ID_MAX = 512;

interface Held {
  order: number;
  mail: ParsedMail;
  raw: Buffer;
  messageId: string;
  /** The `From ` separator's instant, shown when the message has no readable Date. */
  fallbackDate: string | null;
  bytes: number;
}

interface Group {
  ids: Set<string>;
  messages: Held[];
  bytes: number;
  /** Set when an earlier part of this thread was emitted early. */
  continues: { key: string; part: number } | null;
}

const shortHash = (text: string): string => sha256Hex(text).slice(0, 12);
const dateMs = (held: Held): number => {
  const value = held.mail.date ?? held.fallbackDate;
  return value === null ? Number.POSITIVE_INFINITY : Date.parse(value);
};

function extensionOf(path: string): string {
  const base = path.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

const isJunkPath = (path: string): boolean => path.split('/').some((segment) => segment === '__MACOSX' || segment.startsWith('.') || segment.toLowerCase() === 'thumbs.db');

/** An emitted section: heading, body, attachment list, notes. */
function sectionMarkdown(held: Held, lines: readonly AttachmentLine[], bodyMaxBytes: number, stubBody: boolean, notes: readonly string[]): string {
  const { mail } = held;
  const heading = escapeInlineMarkdown(sectionHeading(mail, held.fallbackDate ?? 'Date unknown')).replace(/#/g, '\\#');
  const out: string[] = [`## ${heading}`];
  const body = mail.body;
  if (stubBody || (body.kind !== 'empty' && Buffer.byteLength(body.value, 'utf8') > bodyMaxBytes)) {
    out.push('The message body is too large to show in this note. The original message is attached.');
  } else if (body.kind === 'markdown') {
    out.push(body.value);
  } else if (body.kind === 'plain') {
    const text = plainTextToMarkdown(body.value);
    if (text.length > 0) out.push(text);
  }
  const footer = attachmentsMarkdown(lines, stubBody ? { kind: 'empty', value: '' } : body).trim();
  if (footer.length > 0) out.push(footer);
  for (const note of notes) out.push(plainTextToMarkdown(note));
  return out.join('\n\n');
}

class Threads {
  private readonly byId = new Map<string, Group>();
  private readonly groups = new Set<Group>();
  /** Ids of threads already emitted early, to the key and the part count. */
  private readonly flushed = new Map<string, { key: string; parts: number }>();
  private retained = 0;
  private order = 0;
  private readonly seen = new Set<string>();

  constructor(private readonly ctx: ImporterContext, private readonly limits: MailImportLimits) {}

  hasSeen(messageId: string): boolean {
    if (this.seen.has(messageId)) return true;
    this.seen.add(messageId);
    return false;
  }

  async add(mail: ParsedMail, raw: Buffer, messageId: string, fallbackDate: string | null): Promise<void> {
    const bytes = raw.byteLength + mail.attachments.reduce((sum, a) => sum + a.size, 0) + (mail.body.kind === 'empty' ? 0 : Buffer.byteLength(mail.body.value, 'utf8'));
    // The converted body is all a section needs; the part texts would only cost memory.
    const slim: ParsedMail = { ...mail, text: null, html: null };
    const held: Held = { order: this.order++, mail: slim, raw, messageId, fallbackDate, bytes };
    const ids = relatedMessageIds({ messageId, inReplyTo: mail.inReplyTo, references: mail.references });
    const found = new Set<Group>();
    for (const id of ids) {
      const group = this.byId.get(id);
      if (group !== undefined) found.add(group);
    }
    let target: Group;
    if (found.size === 0) {
      let continues: Group['continues'] = null;
      for (const id of ids) {
        const gone = this.flushed.get(id);
        if (gone !== undefined) { continues = { key: gone.key, part: gone.parts }; break; }
      }
      if (continues !== null) this.ctx.warn({ code: 'thread-split', sourceId: `m-${shortHash(messageId)}` });
      target = { ids: new Set(), messages: [], bytes: 0, continues };
      this.groups.add(target);
    } else {
      const [first, ...others] = [...found];
      target = first!;
      for (const other of others) {
        for (const id of other.ids) { target.ids.add(id); this.byId.set(id, target); }
        target.messages.push(...other.messages);
        target.bytes += other.bytes;
        this.groups.delete(other);
      }
    }
    for (const id of ids) { target.ids.add(id); this.byId.set(id, target); }
    target.messages.push(held);
    target.bytes += bytes;
    this.retained += bytes;
    // Over budget: the oldest-created groups leave (never the one being built).
    if (this.retained > this.limits.retainMaxBytes) {
      for (const group of [...this.groups]) {
        if (this.retained <= this.limits.retainMaxBytes) break;
        if (group === target) continue;
        await this.emit(group, true);
      }
    }
  }

  async finish(): Promise<void> {
    for (const group of [...this.groups]) await this.emit(group, false);
  }

  private async emit(group: Group, early: boolean): Promise<void> {
    this.groups.delete(group);
    this.retained -= group.bytes;
    for (const id of group.ids) if (this.byId.get(id) === group) this.byId.delete(id);
    const messages = [...group.messages].sort((a, b) => dateMs(a) - dateMs(b) || a.order - b.order);
    const first = messages[0]!;
    const baseKey = group.continues?.key ?? threadKeyOf({ messageId: first.messageId, inReplyTo: first.mail.inReplyTo, references: first.mail.references }) ?? first.messageId;
    const part = group.continues === null ? 1 : group.continues.part + 1;
    let sourceId = part === 1 ? baseKey : `${baseKey}~${part}`;
    if (sourceId.length > SOURCE_ID_MAX) sourceId = `h-${sha256Hex(sourceId).slice(0, 40)}`;
    if (early) for (const id of group.ids) this.flushed.set(id, { key: baseKey, parts: part });

    const attachments: StagedAttachmentInput[] = [];
    const heldShas = new Set<string>();
    const sections: string[] = [];
    let textBytes = 0;
    const textBudget = Math.max(1024, Math.floor(this.ctx.limits.maxItemBytes * 0.9));
    const addStored = (name: string, mediaType: string, sha: string, data: Uint8Array): 'stored' | 'full' => {
      if (heldShas.has(sha)) return 'stored';
      if (attachments.length >= ATTACHMENTS_PER_ITEM_MAX) return 'full';
      heldShas.add(sha);
      attachments.push({ name, mediaType, data });
      return 'stored';
    };
    for (const held of messages) {
      const { mail } = held;
      const notes: string[] = [];
      const lines: AttachmentLine[] = [];
      const slug = safeFileName(mailTitleOf(mail.subject).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60), 'message');
      if (addStored(`${slug}.eml`, 'message/rfc822', sha256Hex(held.raw), held.raw) === 'full') notes.push('The original message could not be attached: this note already holds as many files as it may.');
      const flags = storableAttachmentFlags(mail.attachments);
      for (const [index, attachment] of mail.attachments.entries()) {
        const name = safeFileName(attachment.filename ?? '', `attachment-${index + 1}`);
        if (flags[index] !== true) {
          lines.push({ stored: false, name, size: attachment.size, reason: attachment.size > 20 * 1024 * 1024 ? 'too-large' : 'too-many' });
          this.ctx.warn({ code: 'attachment-skipped', sourceId: `m-${shortHash(held.messageId)}` });
          continue;
        }
        const result = addStored(name, attachmentMediaType(attachment.content, attachment.mimeType), attachment.sha256, attachment.content);
        if (result === 'full') {
          lines.push({ stored: false, name, size: attachment.size, reason: 'item-full' });
          this.ctx.warn({ code: 'too-many-attachments', sourceId: `m-${shortHash(held.messageId)}` });
        } else {
          lines.push({ stored: true, name, size: attachment.size, sha256: attachment.sha256 });
        }
      }
      if (mail.htmlState === 'skipped' && mail.body.kind === 'plain') notes.push('The HTML version of this message was too complex to convert; its text version is shown.');
      const stub = textBytes > textBudget;
      const text = sectionMarkdown(held, lines, this.limits.bodyMaxBytes, stub, notes);
      textBytes += Buffer.byteLength(text, 'utf8') + 2;
      sections.push(text);
    }

    const times = messages.map((m) => m.mail.date ?? m.fallbackDate).filter((d): d is string => d !== null).sort();
    const ids = messages.map((m) => m.messageId);
    const idsFit = ids.reduce((sum, id) => sum + id.length + 4, 0) <= MESSAGE_IDS_META_MAX_CHARS;
    await this.ctx.emit({
      sourceId,
      type: 'note',
      title: mailTitleOf(first.mail.subject),
      body: { format: 'markdown', text: sections.join('\n\n') },
      sourceMeta: {
        mail: true, messageId: first.messageId, threadKey: baseKey, messageCount: messages.length,
        ...(first.mail.from === null ? {} : { from: first.mail.from.address }),
        ...(times.length === 0 ? {} : { firstDate: times[0], lastDate: times[times.length - 1] }),
        ...(idsFit && part === 1 ? { messageIds: ids } : {}),
      },
      attachments,
    });
  }
}

type Source = { kind: 'mbox'; chunks: AsyncIterable<Uint8Array> } | { kind: 'eml'; entry: ArchiveEntry };

/** Peeks the first bytes of an entry: an mbox starts with a `From ` separator line. */
async function peekIsMbox(entry: ArchiveEntry): Promise<{ isMbox: boolean; chunks: AsyncIterable<Uint8Array> }> {
  const iterator = entry.body()[Symbol.asyncIterator]();
  const head: Uint8Array[] = [];
  let have = 0;
  let finished = false;
  while (have < 5 && !finished) {
    const next = await iterator.next();
    if (next.done === true) { finished = true; break; }
    head.push(next.value);
    have += next.value.byteLength;
  }
  const prefix = Buffer.concat(head.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).subarray(0, 5).toString('latin1');
  const chunks = (async function* (): AsyncGenerator<Uint8Array> {
    yield* head;
    if (finished) return;
    for (;;) {
      const next = await iterator.next();
      if (next.done === true) return;
      yield next.value;
    }
  })();
  return { isMbox: prefix === 'From ', chunks };
}

async function readEml(entry: ArchiveEntry, limits: MailImportLimits): Promise<Buffer | null> {
  try {
    return await entry.bytes(limits.messageMaxBytes);
  } catch (error) {
    if (error instanceof ArchiveRefusedError && error.reason === 'entry-too-large') return null;
    throw error;
  }
}

export function createMboxEmlImporter(overrides: Partial<MailImportLimits> = {}): ImporterPlugin {
  const limits: MailImportLimits = { ...MAIL_IMPORT_DEFAULT_LIMITS, ...overrides };
  return {
    kind: MAIL_IMPORT_KIND,
    label: 'Mail (mbox or eml)',
    accepts: ['zip', 'file'],
    async parse(archive: ImportArchive, ctx: ImporterContext): Promise<void> {
      const threads = new Threads(ctx, limits);
      let count = 0;
      let stopped = false;

      /** One raw message: parsed by the mail pipeline's parser, then added to its thread. Every failure is a warning. */
      async function message(raw: Buffer, separatorDate: string | null): Promise<void> {
        if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
        count += 1;
        if (count > limits.maxMessages) {
          if (!stopped) ctx.warn({ code: 'message-limit' });
          stopped = true;
          return;
        }
        const tag = `m-${sha256Hex(raw).slice(0, 12)}`;
        let parsed: Awaited<ReturnType<typeof parseRawMail>>;
        try {
          parsed = await parseRawMail(raw);
        } catch {
          ctx.warn({ code: 'message-unparseable', sourceId: tag });
          return;
        }
        if (!parsed.ok) {
          ctx.warn({ code: parsed.reason === 'too-large' ? 'message-too-large' : 'message-unparseable', sourceId: tag });
          return;
        }
        const messageId = parsed.mail.messageId ?? syntheticMessageId(raw);
        if (threads.hasSeen(messageId)) {
          ctx.warn({ code: 'duplicate-source-id', sourceId: `m-${shortHash(messageId)}` });
          return;
        }
        await threads.add(parsed.mail, raw, messageId, separatorDate);
      }

      async function source(src: Source): Promise<void> {
        if (src.kind === 'eml') {
          const raw = await readEml(src.entry, limits);
          if (raw === null) { ctx.warn({ code: 'message-too-large' }); return; }
          if (raw.byteLength > 0) await message(raw, null);
          return;
        }
        for await (const piece of splitMbox(src.chunks, { messageMaxBytes: limits.messageMaxBytes })) {
          if (stopped) break;
          if (piece.oversize) { ctx.warn({ code: 'message-too-large' }); count += 1; continue; }
          await message(piece.raw, piece.separatorDate);
        }
      }

      for await (const entry of archive.entries()) {
        if (stopped) break;
        if (isJunkPath(entry.path)) continue;
        const ext = extensionOf(entry.path);
        if (ext === 'eml') await source({ kind: 'eml', entry });
        else if (ext === 'mbox' || ext === 'mbx') await source({ kind: 'mbox', chunks: entry.body() });
        else if (archive.kind === 'file' || ext === '' || ext === 'txt') {
          // A single file, or an unlabelled one: decided by its first bytes.
          const peeked = await peekIsMbox(entry);
          if (peeked.isMbox || archive.kind === 'file') {
            if (peeked.isMbox) await source({ kind: 'mbox', chunks: peeked.chunks });
            else {
              const parts: Buffer[] = [];
              let total = 0;
              let over = false;
              for await (const chunk of peeked.chunks) {
                total += chunk.byteLength;
                if (total > limits.messageMaxBytes) { over = true; continue; }
                parts.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
              }
              if (over) ctx.warn({ code: 'message-too-large' });
              else if (total > 0) await message(Buffer.concat(parts, total), null);
            }
          } else {
            for await (const chunk of peeked.chunks) void chunk;
            ctx.warn({ code: 'entry-skipped' });
          }
        } else ctx.warn({ code: 'entry-skipped' });
      }
      await threads.finish();
    },
  };
}

export const mboxEmlImporter: ImporterPlugin = createMboxEmlImporter();
