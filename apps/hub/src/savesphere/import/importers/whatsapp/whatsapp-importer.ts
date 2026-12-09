import { ATTACHMENTS_PER_ITEM_MAX, hostOfUrl, normalizeUrl } from '@dude/savesphere';
import { NOTE_SOURCE_MAX_BYTES } from '@dude/savesphere-doc/markdown-to-doc';
import { ArchiveRefusedError } from '../../import-archive.js';
import type { ArchiveEntry, ImportArchive } from '../../import-archive.js';
import type { ImporterContext, ImporterPlugin, StagedAttachmentInput } from '../../importer-types.js';
import { attachmentMediaType, cleanTitle, escapeInlineMarkdown, escapeLeadingMarker, importBlobHref, safeFileName, sha256Hex } from '../import-text.js';
import { isEncryptionNotice, parseWhatsAppChat } from './whatsapp-parse.js';
import type { WaChat, WaMessage } from './whatsapp-parse.js';

/**
 * The WhatsApp chat export importer (32-SS3, Milestone 915, PD-197 importer 4, PD-182, PD-204). It reads a chat export `.txt`, or a ZIP holding one or more chat `.txt` files (`_chat.txt` on iOS,
 * `WhatsApp Chat with <name>.txt` on Android) together with the media the chat points at.
 *
 * - **One `note` per chat** (a conversation stays a note, PD-182). The body is one section per day (`## 2024-03-12`) and one paragraph per message: time, sender in bold, the text (a multi-line message
 *   keeps its line breaks). Every character of a message is escaped, so nothing in a chat can become a heading, a list or a block id; a link becomes a Markdown link to the same address. System lines
 *   (someone joined, the group subject changed) are kept in italics; the end-to-end encryption notice every export starts with is dropped. `whatsapp-parse.ts` decides the locale's date format and
 *   which of day and month comes first from the data.
 * - **Links become `bookmark` items**, one per normalized address in the chat (the first occurrence names the sender and the day), committed pending for the existing link-fetch sweep.
 * - **Media** that the zip holds become attachments of the chat note (identical files once); an image is an `[image: name]` link to its attachment, any other file a link (PD-182). A reference to a
 *   file the export does not contain is plain text and the warning `attachment-missing`; `<Media omitted>` (an export made without media) is a plain "media omitted" line, no warning.
 * - **Identity.** The source id is a hash of the chat name and the FIRST message's timestamp as written, so a later export of the same chat (the same messages plus newer ones) is a new VERSION of the
 *   same note, not a second note; the source meta keeps the number of messages and a hash of the first and last one. Bookmarks are keyed by their normalized address.
 * - **Size (PD-204).** A chat whose Markdown is over 2 MiB is emitted as a `file` item with the chat text as its original and the warning `item-too-large`; its links still become bookmarks.
 * - **Safe.** The chat text is read once under `chatMaxBytes`; media are held only while needed (an entry that no chat names is skipped once a chat has been read, and the total held is bounded). Warnings
 *   carry the chat's short id or nothing, never a name or a line.
 */
export interface WhatsAppLimits {
  /** Bytes of one chat text. */
  chatMaxBytes: number;
  /** Bytes of one media file. */
  mediaMaxBytes: number;
  /** Bytes of media held while the archive is read. */
  retainMaxBytes: number;
}

const MiB = 1024 * 1024;
export const WHATSAPP_DEFAULT_LIMITS: Readonly<WhatsAppLimits> = { chatMaxBytes: 64 * MiB, mediaMaxBytes: 128 * MiB, retainMaxBytes: 512 * MiB };

const WHATSAPP_KIND = 'whatsapp';
const SOURCE_ID_MAX = 512;

interface ParsedChat {
  name: string;
  matched: boolean;
  text: string;
  chat: WaChat;
}

interface MediaFile { name: string; bytes: Buffer; sha256: string; mediaType: string }

const baseOf = (path: string): string => path.split('/').pop() ?? path;
const isJunk = (path: string): boolean => path.split('/').some((segment) => segment === '__MACOSX' || segment.startsWith('.'));

/** The chat's name from its file (or its folder, or the upload) and whether the file name had the `WhatsApp Chat with` form. */
export function chatNameOf(entryPath: string, uploadName: string | null): { name: string; matched: boolean } {
  const parts = entryPath.split('/');
  const stem = (value: string): string => value.replace(/\.(?:txt|zip)$/i, '');
  let candidate = stem(parts[parts.length - 1] ?? '');
  if (candidate.toLowerCase() === '_chat') candidate = parts.length > 1 ? parts[parts.length - 2]! : stem(uploadName ?? '');
  const prefixed = /^whatsapp chat\s*(?:with|-|–|—)\s*/i;
  const matched = prefixed.test(candidate);
  const name = candidate.replace(prefixed, '').replace(/\s*\(\d+\)$/, '').trim();
  return { name: name.length === 0 ? 'Chat' : name, matched };
}

const OMITTED = /^<?\s*(?:(?:media|image|video|audio|sticker|gif|document|contact card|voice message|ptt)\s+omitted|omitted)\s*>?$/i;
const ATTACHMENT_TAG = /^<\s*attachment\s*:\s*(.{1,255}?)\s*>$/i;
const FILE_ATTACHED = /^(.{1,200}?\.[A-Za-z0-9]{2,5})\s+\([^()]{3,40}\)$/;

type Media = { kind: 'file'; name: string } | { kind: 'omitted' };

/** The media reference a message's first line makes, if it makes one. */
function mediaOf(line: string): Media | null {
  const text = line.trim();
  if (OMITTED.test(text)) return { kind: 'omitted' };
  const tag = ATTACHMENT_TAG.exec(text);
  if (tag !== null) return { kind: 'file', name: baseOf(tag[1]!) };
  const attached = FILE_ATTACHED.exec(text);
  if (attached !== null) return { kind: 'file', name: baseOf(attached[1]!) };
  return null;
}

const URL_PATTERN = /https?:\/\/[^\s<>"\u200e]+/gi;
const TRAILING = /[.,;:!?'")\]}>]$/;

/** The address inside a matched URL candidate (trailing punctuation and an unbalanced `)` are not part of it) and what was cut off. */
function trimUrl(candidate: string): { url: string; tail: string } {
  let url = candidate;
  let tail = '';
  while (TRAILING.test(url)) {
    const last = url.slice(-1);
    if (last === ')' && (url.match(/\(/g)?.length ?? 0) >= (url.match(/\)/g)?.length ?? 0)) break;
    tail = last + tail;
    url = url.slice(0, -1);
  }
  return { url, tail };
}

interface LinkSeen { url: string; sender: string | null; at: string | null }

/** One line of message text as Markdown: escaped text, a link for every address. Addresses found are reported. */
function renderText(text: string, found: (url: string) => void): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const at = match.index ?? 0;
    const { url, tail } = trimUrl(match[0]);
    if (normalizeUrl(url) === null) continue;
    out += escapeInlineMarkdown(text.slice(last, at));
    out += `[${escapeInlineMarkdown(url)}](${url.replace(/\(/g, '%28').replace(/\)/g, '%29')})${escapeInlineMarkdown(tail)}`;
    found(url);
    last = at + match[0].length;
  }
  return out + escapeInlineMarkdown(text.slice(last));
}

const timeOf = (message: WaMessage): string => (message.at === null ? '' : `${message.at.slice(11, 16)} `);

class Renderer {
  readonly links = new Map<string, LinkSeen>();
  readonly attachments: StagedAttachmentInput[] = [];
  private readonly held = new Set<string>();
  missing = 0;
  tooMany = 0;

  constructor(private readonly media: ReadonlyMap<string, MediaFile>) {}

  private attach(file: MediaFile): boolean {
    if (this.held.has(file.sha256)) return true;
    if (this.attachments.length >= ATTACHMENTS_PER_ITEM_MAX) return false;
    this.held.add(file.sha256);
    this.attachments.push({ name: file.name, mediaType: file.mediaType, data: file.bytes });
    return true;
  }

  private mediaLine(media: Media): string {
    if (media.kind === 'omitted') return '*media omitted*';
    const file = this.media.get(media.name.toLowerCase());
    if (file === undefined) { this.missing += 1; return escapeInlineMarkdown(`${media.name} (not in the export)`); }
    if (!this.attach(file)) { this.tooMany += 1; return escapeInlineMarkdown(`${media.name} (not saved, too many attachments)`); }
    const href = importBlobHref(file.sha256);
    return file.mediaType.startsWith('image/') ? `[image: ${escapeInlineMarkdown(file.name)}](${href})` : `[${escapeInlineMarkdown(file.name)}](${href})`;
  }

  message(message: WaMessage): string | null {
    const parts: string[] = [];
    const found = (url: string): void => {
      const key = normalizeUrl(url);
      if (key !== null && !this.links.has(key)) this.links.set(key, { url, sender: message.sender, at: message.at });
    };
    const lines = message.lines;
    if (message.system) {
      for (const line of lines) if (line.trim().length > 0) parts.push(`*${escapeInlineMarkdown(line.trim())}*`);
      return parts.length === 0 ? null : `${timeOf(message)}${parts.join('\\\n')}`.trimStart();
    }
    const media = lines[0] === undefined ? null : mediaOf(lines[0]);
    lines.forEach((line, index) => {
      if (line.trim().length === 0) return;
      const rendered = index === 0 && media !== null ? this.mediaLine(media) : renderText(line.trim(), found);
      parts.push(parts.length === 0 ? rendered : escapeLeadingMarker(rendered));
    });
    if (parts.length === 0) return null;
    const sender = message.sender === null ? '' : `**${escapeInlineMarkdown(message.sender)}**: `;
    return `${timeOf(message)}${sender}${parts.join('\\\n')}`;
  }
}

function bodyOf(chat: WaChat, renderer: Renderer): { text: string; messages: number } {
  const out: string[] = [];
  let day: string | null = null;
  let messages = 0;
  for (const message of chat.messages) {
    if (isEncryptionNotice(message)) continue;
    const paragraph = renderer.message(message);
    if (paragraph === null) continue;
    messages += 1;
    const date = message.at === null ? null : message.at.slice(0, 10);
    if (date !== null && date !== day) { out.push(`## ${date}`); day = date; }
    out.push(paragraph);
  }
  return { text: out.join('\n\n'), messages };
}

const messageHash = (message: WaMessage): string => sha256Hex(`${message.stamp}\n${message.sender ?? ''}\n${message.lines.join('\n')}`).slice(0, 16);

async function readChat(entry: ArchiveEntry, limits: WhatsAppLimits): Promise<string | null> {
  try {
    return await entry.text(limits.chatMaxBytes);
  } catch (error) {
    if (error instanceof ArchiveRefusedError && error.reason === 'entry-too-large') return null;
    throw error;
  }
}

export function createWhatsAppImporter(overrides: Partial<WhatsAppLimits> = {}): ImporterPlugin {
  const limits: WhatsAppLimits = { ...WHATSAPP_DEFAULT_LIMITS, ...overrides };
  return {
    kind: WHATSAPP_KIND,
    label: 'WhatsApp',
    accepts: ['zip', 'file'],
    async parse(archive: ImportArchive, ctx: ImporterContext): Promise<void> {
      const chats: ParsedChat[] = [];
      const wanted = new Set<string>();
      const media = new Map<string, MediaFile>();
      let retained = 0;

      for await (const entry of archive.entries()) {
        if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
        if (isJunk(entry.path)) continue;
        const base = baseOf(entry.path);
        if (/\.txt$/i.test(base)) {
          const text = await readChat(entry, limits);
          if (text === null) { ctx.warn({ code: 'content-refused' }); continue; }
          const chat = parseWhatsAppChat(text);
          if (chat === null) { ctx.warn({ code: archive.kind === 'file' ? 'entry-unreadable' : 'entry-skipped' }); continue; }
          const { name, matched } = chatNameOf(entry.path, ctx.fileName);
          chats.push({ name, matched, text, chat });
          for (const message of chat.messages) {
            const reference = message.lines[0] === undefined ? null : mediaOf(message.lines[0]);
            if (reference?.kind === 'file') wanted.add(reference.name.toLowerCase());
          }
          continue;
        }
        if (archive.kind !== 'zip') { ctx.warn({ code: 'entry-skipped' }); continue; }
        const key = base.toLowerCase();
        // Once a chat has been read, only the files it names are worth holding.
        if (chats.length > 0 && !wanted.has(key)) continue;
        if (media.has(key)) continue;
        let bytes: Buffer;
        try {
          bytes = await entry.bytes(limits.mediaMaxBytes);
        } catch (error) {
          if (error instanceof ArchiveRefusedError && error.reason === 'entry-too-large') { ctx.warn({ code: 'attachment-too-large' }); continue; }
          throw error;
        }
        if (retained + bytes.length > limits.retainMaxBytes) { ctx.warn({ code: 'attachment-skipped' }); continue; }
        retained += bytes.length;
        media.set(key, { name: safeFileName(base, 'attachment'), bytes, sha256: sha256Hex(bytes), mediaType: attachmentMediaType(bytes, null) });
      }

      if (chats.length === 0 && archive.kind === 'zip') ctx.warn({ code: 'entry-unreadable' });
      for (const parsed of chats) {
        if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
        await emitChat(parsed, media, ctx);
      }
    },
  };
}

async function emitChat(parsed: ParsedChat, media: ReadonlyMap<string, MediaFile>, ctx: ImporterContext): Promise<void> {
  const { chat, name } = parsed;
  const real = chat.messages.filter((message) => !isEncryptionNotice(message));
  const first = real[0] ?? chat.messages[0]!;
  const sourceId = `wa-${sha256Hex(`${name}\n${first.stamp}`).slice(0, 32)}`;
  if (real.length === 0) { ctx.warn({ code: 'entry-skipped', sourceId }); return; }
  if (chat.guessed) ctx.warn({ code: 'date-format-guessed', sourceId });

  const renderer = new Renderer(media);
  const { text, messages } = bodyOf(chat, renderer);
  for (let i = 0; i < renderer.missing; i += 1) ctx.warn({ code: 'attachment-missing', sourceId });
  for (let i = 0; i < renderer.tooMany; i += 1) ctx.warn({ code: 'too-many-attachments', sourceId });
  const title = parsed.matched ? cleanTitle(`WhatsApp chat with ${name}`) : cleanTitle(name === 'Chat' ? 'WhatsApp chat' : name);
  const senders = [...new Set(real.map((m) => m.sender).filter((s): s is string => s !== null))].slice(0, 50);
  const lastReal = real[real.length - 1]!;
  const sourceMeta: Record<string, unknown> = {
    chat: name.slice(0, 200), messageCount: messages, dateOrder: chat.order, participants: senders.map((s) => s.slice(0, 80)),
    ...(first.at === null ? {} : { firstAt: first.at }),
    ...(lastReal.at === null ? {} : { lastAt: lastReal.at }),
    firstMessage: messageHash(real[0]!), lastMessage: messageHash(lastReal),
  };

  if (Buffer.byteLength(text, 'utf8') > NOTE_SOURCE_MAX_BYTES) {
    // PD-204: too large for a note. The chat text itself is the original of a `file` item.
    ctx.warn({ code: 'item-too-large', sourceId });
    await ctx.emit({
      sourceId, type: 'file', title, sourceMeta,
      attachments: [{ name: safeFileName(`${title}.txt`, 'chat.txt'), mediaType: 'text/plain', role: 'original', data: Buffer.from(parsed.text, 'utf8') }],
    });
  } else {
    await ctx.emit({ sourceId, type: 'note', title, body: { format: 'markdown', text }, sourceMeta, attachments: renderer.attachments });
  }

  for (const [key, link] of renderer.links) {
    if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
    const id = `link-${key}`;
    const host = hostOfUrl(link.url) ?? 'link';
    await ctx.emit({
      sourceId: id.length > SOURCE_ID_MAX ? `link-h-${sha256Hex(key).slice(0, 40)}` : id,
      type: 'bookmark', title: cleanTitle(host), url: link.url,
      body: { format: 'plain', text: `Shared in the WhatsApp chat with ${name}${link.sender === null ? '' : ` by ${link.sender}`}${link.at === null ? '' : ` on ${link.at.slice(0, 10)}`}.` },
      sourceMeta: { chat: name.slice(0, 200), ...(link.sender === null ? {} : { sender: link.sender.slice(0, 80) }), ...(link.at === null ? {} : { at: link.at }) },
    });
  }
}

export const whatsappImporter: ImporterPlugin = createWhatsAppImporter();
