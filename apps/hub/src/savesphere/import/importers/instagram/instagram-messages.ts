import { ATTACHMENTS_PER_ITEM_MAX, normalizeUrl } from '@dude-devtools/savesphere';
import type { StagedAttachmentInput } from '../../importer-types.js';
import { escapeInlineMarkdown, escapeLeadingMarker, importBlobHref, renderTextWithLinks, sha256Hex } from '../import-text.js';
import { fixMojibake, isRecord, textOf } from '../json-input.js';
import type { JsonRecord } from '../json-input.js';

/**
 * Direct messages in an Instagram JSON export (32-SS3, Milestone 916, PD-197 importer 6). A thread is a folder `messages/inbox/<thread>/` holding `message_1.json`, `message_2.json`, ... Each file has
 * `participants` (`[{ name }]`), the thread `title` and `messages` (newest first; `sender_name`, `timestamp_ms`, `content`, `share.link`, `photos` / `videos` / `audio_files` / `files` / `gifs` with a `uri`
 * relative to the export root, `is_unsent`). All strings are UTF-8 bytes read as Latin-1 and are repaired with `fixMojibake`.
 *
 * Pure functions over parsed JSON: bounded, type-checked, no recursion over the document.
 */
export interface RawMedia { uri: string }

export interface RawMessage {
  /** Epoch milliseconds, or null. */
  at: number | null;
  sender: string | null;
  text: string | null;
  shareLink: string | null;
  shareText: string | null;
  unsent: boolean;
  callSeconds: number | null;
  media: RawMedia[];
  /** The file number and the position inside the file, so equal times keep the order the thread had. */
  file: number;
  index: number;
}

export interface ThreadFile {
  participants: string[] | null;
  title: string | null;
  messages: RawMessage[];
  /** Messages past the per-file cap. */
  dropped: number;
}

export const MESSAGES_PER_FILE_MAX = 200_000;
const TEXT_MAX = 20_000;
const MEDIA_PER_MESSAGE_MAX = 50;
const NAME_MAX = 200;
const MEDIA_KEYS = ['photos', 'videos', 'audio_files', 'files', 'gifs'] as const;

const clean = (value: unknown, max: number): string | null => {
  const text = textOf(value, max);
  return text === null ? null : fixMojibake(text);
};

function mediaOf(message: JsonRecord): RawMedia[] {
  const out: RawMedia[] = [];
  for (const key of MEDIA_KEYS) {
    const list = message[key];
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, MEDIA_PER_MESSAGE_MAX)) {
      if (!isRecord(item)) continue;
      const uri = textOf(item['uri'], 1024);
      if (uri !== null && uri.length > 0) out.push({ uri });
      if (out.length >= MEDIA_PER_MESSAGE_MAX) return out;
    }
  }
  return out;
}

/** The thread file a parsed JSON document is, or null when it is not one. `file` is the number in `message_<n>.json`. */
export function parseThreadFile(root: unknown, file: number): ThreadFile | null {
  if (!isRecord(root) || !Array.isArray(root['messages'])) return null;
  const participantsRaw = root['participants'];
  let participants: string[] | null = null;
  if (Array.isArray(participantsRaw)) {
    participants = [];
    for (const item of participantsRaw.slice(0, 1000)) {
      const name = isRecord(item) ? clean(item['name'], NAME_MAX) : null;
      participants.push(name ?? '');
    }
  }
  const list = root['messages'];
  const count = Math.min(list.length, MESSAGES_PER_FILE_MAX);
  const messages: RawMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    const item = list[i];
    if (!isRecord(item)) continue;
    const stamp = item['timestamp_ms'];
    const at = typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 1.1e12 && stamp < 4.1e12 ? Math.floor(stamp) : null;
    const share = isRecord(item['share']) ? item['share'] : null;
    const shareLinkRaw = share === null ? null : textOf(share['link'], 8192);
    const call = item['call_duration'];
    messages.push({
      at, sender: clean(item['sender_name'], NAME_MAX), text: clean(item['content'], TEXT_MAX),
      shareLink: shareLinkRaw !== null && normalizeUrl(shareLinkRaw) !== null ? shareLinkRaw.trim() : null,
      shareText: share === null ? null : clean(share['share_text'], TEXT_MAX),
      unsent: item['is_unsent'] === true, callSeconds: typeof call === 'number' && Number.isFinite(call) && call >= 0 ? Math.floor(call) : null,
      media: mediaOf(item), file, index: i,
    });
  }
  return { participants, title: clean(root['title'], NAME_MAX), messages, dropped: list.length - count };
}

/** Oldest first; equal times keep the thread's own order (a file lists newest first, and `message_1` is the newest file). */
export function sortOldestFirst(messages: readonly RawMessage[]): RawMessage[] {
  return [...messages].sort((a, b) => {
    const ta = a.at ?? Number.MAX_SAFE_INTEGER;
    const tb = b.at ?? Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    if (a.file !== b.file) return b.file - a.file;
    return b.index - a.index;
  });
}

export const messageHash = (message: RawMessage): string => sha256Hex(`${message.at ?? ''}\n${message.sender ?? ''}\n${message.text ?? ''}\n${message.shareLink ?? ''}\n${message.media.map((m) => m.uri).join('|')}`).slice(0, 16);

// ---- media -------------------------------------------------------------------------------------------------------------------------------------------------

/** The key an archive path and a message's `uri` share: lower case, from the `messages` folder on (the export may sit inside a folder of its own). */
export function mediaKeyOf(path: string): string {
  const segments = path.replace(/\\/g, '/').replace(/^\.?\/+/, '').toLowerCase().split('/');
  const at = segments.indexOf('messages');
  return (at >= 0 ? segments.slice(at) : segments).join('/');
}

export interface HeldMedia { name: string; bytes: Buffer; sha256: string; mediaType: string }

/** An Instagram address worth a bookmark when it appears in message text: a post, a reel or an IGTV video. */
export const isInstagramPostUrl = (url: string): boolean => /^https?:\/\/(?:www\.)?instagram\.com\/(?:[^/?#]+\/)?(?:p|reel|reels|tv)\/[^/?#]+/i.test(url.trim());

export interface LinkSeen { url: string; sender: string | null; at: number | null }

/** Renders a thread as Markdown: a section per day, a paragraph per message. Media become attachments (identical files once), shared posts and reels are collected as links. */
export class ThreadRenderer {
  readonly links = new Map<string, LinkSeen>();
  readonly attachments: StagedAttachmentInput[] = [];
  private readonly held = new Set<string>();
  missing = 0;
  tooMany = 0;

  constructor(private readonly media: ReadonlyMap<string, HeldMedia>) {}

  private attach(file: HeldMedia): boolean {
    if (this.held.has(file.sha256)) return true;
    if (this.attachments.length >= ATTACHMENTS_PER_ITEM_MAX) return false;
    this.held.add(file.sha256);
    this.attachments.push({ name: file.name, mediaType: file.mediaType, data: file.bytes });
    return true;
  }

  private mediaLine(uri: string): string {
    const file = this.media.get(mediaKeyOf(uri));
    const label = escapeInlineMarkdown(uri.split('/').pop() ?? 'file');
    if (file === undefined) { this.missing += 1; return `${label} (not in the export)`; }
    if (!this.attach(file)) { this.tooMany += 1; return `${label} (not saved, too many attachments)`; }
    const href = importBlobHref(file.sha256);
    const name = escapeInlineMarkdown(file.name);
    return file.mediaType.startsWith('image/') ? `[image: ${name}](${href})` : `[${name}](${href})`;
  }

  private note(url: string, message: RawMessage): void {
    const key = normalizeUrl(url);
    if (key !== null && !this.links.has(key)) this.links.set(key, { url, sender: message.sender, at: message.at });
  }

  message(message: RawMessage): string | null {
    const lines: string[] = [];
    const found = (url: string): void => { if (isInstagramPostUrl(url)) this.note(url, message); };
    if (message.unsent) lines.push('*unsent message*');
    if (message.text !== null && message.text.trim().length > 0) {
      for (const line of message.text.split(/\r?\n/)) if (line.trim().length > 0) lines.push(renderTextWithLinks(line.trim(), found));
    }
    if (message.shareLink !== null) {
      this.note(message.shareLink, message);
      const href = message.shareLink.replace(/\(/g, '%28').replace(/\)/g, '%29');
      lines.push(`shared [${escapeInlineMarkdown(message.shareLink)}](${href})`);
      if (message.shareText !== null && message.shareText.trim().length > 0 && message.shareText.trim() !== message.text?.trim()) lines.push(renderTextWithLinks(message.shareText.trim().slice(0, 500), () => undefined));
    }
    for (const media of message.media) lines.push(this.mediaLine(media.uri));
    if (message.callSeconds !== null) lines.push(`*call, ${message.callSeconds} seconds*`);
    if (lines.length === 0) return null;
    const time = message.at === null ? '' : `${new Date(message.at).toISOString().slice(11, 16)} `;
    const sender = message.sender === null || message.sender.length === 0 ? '' : `**${escapeInlineMarkdown(message.sender)}**: `;
    const prefix = `${time}${sender}`;
    return `${prefix}${lines.map((line, index) => (index === 0 && prefix.length > 0 ? line : escapeLeadingMarker(line))).join('\\\n')}`;
  }
}

/** The whole body of a thread (messages oldest first) and how many messages it holds. */
export function threadBody(messages: readonly RawMessage[], renderer: ThreadRenderer): { text: string; count: number } {
  const out: string[] = [];
  let day: string | null = null;
  let count = 0;
  for (const message of messages) {
    const paragraph = renderer.message(message);
    if (paragraph === null) continue;
    count += 1;
    const date = message.at === null ? null : new Date(message.at).toISOString().slice(0, 10);
    if (date !== null && date !== day) { out.push(`## ${date}`); day = date; }
    out.push(paragraph);
  }
  return { text: out.join('\n\n'), count };
}
