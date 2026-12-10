import { hostOfUrl } from '@dude-devtools/savesphere';
import { NOTE_SOURCE_MAX_BYTES } from '@dude-devtools/savesphere-doc/markdown-to-doc';
import { ArchiveRefusedError } from '../../import-archive.js';
import type { ImportArchive } from '../../import-archive.js';
import type { ImporterContext, ImporterPlugin } from '../../importer-types.js';
import { attachmentMediaType, cleanTitle, safeFileName, sha256Hex } from '../import-text.js';
import { isoOfSeconds, readJsonEntry } from '../json-input.js';
import { isSavedPath, parseSavedFile } from './instagram-saved.js';
import type { SavedPost } from './instagram-saved.js';
import { ThreadRenderer, mediaKeyOf, messageHash, parseThreadFile, sortOldestFirst, threadBody } from './instagram-messages.js';
import type { HeldMedia, LinkSeen, RawMessage } from './instagram-messages.js';

/**
 * The Instagram JSON archive importer (32-SS3, Milestone 916, PD-197 importer 6, PD-182, PD-204): the zip of Instagram's "Download your information" in JSON format (or one JSON file of it). It reads two
 * things and ignores the rest of the export:
 *
 * - **Saved posts** (`saved_posts.json`, `saved_saved_media.json`, `saved_collections.json`, in any of the layouts of `instagram-saved.ts`): one `bookmark` per distinct address (the capture normalizer's
 *   form), tag `instagram`, the saved time and the owner in `source_meta`, the first collection the post sits in as a collection under the run's (all of them in `source_meta.collections`). The source id is
 *   a hash of the normalized address and the earliest saved time, so a re-export of the same save is the same item.
 * - **Direct messages** (`messages/inbox/<thread>/message_<n>.json`): every thread with one or two participants becomes ONE conversation `note` (a conversation stays a note, PD-182), messages oldest first
 *   across all its files, a section per day and a paragraph per message, every character escaped, Instagram's UTF-8-read-as-Latin-1 text repaired. Shared posts and reels (and Instagram post addresses in
 *   the text) become `bookmark` items, deduplicated by normalized address against each other and against the saved posts. Photos, videos, audio and files that the zip holds become attachments (an image is
 *   an `[image: name]` link, PD-182); a file the export does not contain is text plus `attachment-missing`. A thread with more than two participants is skipped, counted as `group-thread-skipped`. The
 *   source id is a hash of the thread's folder name, so a longer re-export is a new VERSION of the same note.
 * - **Size (PD-204).** A thread over 2 MiB of Markdown is a `file` item with the Markdown as its original and the warning `item-too-large`.
 * - **Safe.** Each JSON is read under a byte cap, parsed once and walked only through type guards and bounded loops (`instagram-saved.ts`, `instagram-messages.ts`): a wrong type, an absurd array or a
 *   deeply nested value costs items or a warning, never the run. Media are held only while needed and under a total budget. Warnings carry a short hash or nothing, never a name or a line.
 */
export interface InstagramLimits {
  /** Bytes of one JSON file. */
  jsonMaxBytes: number;
  /** Bytes of one media file. */
  mediaMaxBytes: number;
  /** Bytes of media held while the archive is read. */
  retainMaxBytes: number;
  /** Messages held over every thread. */
  messagesMax: number;
}

const MiB = 1024 * 1024;
export const INSTAGRAM_DEFAULT_LIMITS: Readonly<InstagramLimits> = { jsonMaxBytes: 96 * MiB, mediaMaxBytes: 64 * MiB, retainMaxBytes: 256 * MiB, messagesMax: 1_000_000 };

export const INSTAGRAM_KIND = 'instagram';
const THREAD_PATH = /(?:^|\/)messages\/(inbox|archived_threads|message_requests|filtered_threads)\/([^/]+)\/message_(\d+)\.json$/i;
const THREAD_MEDIA_PATH = /(?:^|\/)messages\/(?:inbox|archived_threads|message_requests|filtered_threads)\/([^/]+)\/[^/]+(?:\/[^/]+)*$/i;
const TAGS = ['instagram'] as const;
const SOURCE_ID_MAX = 512;

interface Thread {
  folder: string;
  box: string;
  messages: RawMessage[];
  participants: string[] | null;
  title: string | null;
  senders: Set<string>;
}

interface SavedAcc { url: string; savedAt: number | null; owners: Set<string>; collections: string[] }

const dayOf = (seconds: number | null): string | null => (seconds === null ? null : isoOfSeconds(seconds).slice(0, 10));

export function createInstagramImporter(overrides: Partial<InstagramLimits> = {}): ImporterPlugin {
  const limits: InstagramLimits = { ...INSTAGRAM_DEFAULT_LIMITS, ...overrides };
  return {
    kind: INSTAGRAM_KIND,
    label: 'Instagram',
    accepts: ['zip', 'file'],
    async parse(archive: ImportArchive, ctx: ImporterContext): Promise<void> {
      const saved = new Map<string, SavedAcc>();
      const threads = new Map<string, Thread>();
      const media = new Map<string, HeldMedia>();
      const heldByFolder = new Map<string, string[]>();
      const seenFolders = new Set<string>();
      const wanted = new Set<string>();
      let retained = 0;
      let totalMessages = 0;
      let messagesCapped = false;
      let recognised = 0;

      const addSaved = (posts: readonly SavedPost[]): void => {
        for (const post of posts) {
          const have = saved.get(post.normalized);
          if (have === undefined) {
            saved.set(post.normalized, { url: post.url, savedAt: post.savedAt, owners: new Set(post.owner === null ? [] : [post.owner]), collections: post.collection === null ? [] : [post.collection] });
            continue;
          }
          if (post.savedAt !== null && (have.savedAt === null || post.savedAt < have.savedAt)) have.savedAt = post.savedAt;
          if (post.owner !== null) have.owners.add(post.owner);
          if (post.collection !== null && !have.collections.includes(post.collection) && have.collections.length < 20) have.collections.push(post.collection);
        }
      };

      const addThread = (folder: string, box: string, fileNumber: number, root: unknown): boolean => {
        const parsed = parseThreadFile(root, fileNumber);
        if (parsed === null) return false;
        const thread = threads.get(folder) ?? { folder, box, messages: [], participants: null, title: null, senders: new Set<string>() };
        threads.set(folder, thread);
        if (thread.participants === null) thread.participants = parsed.participants;
        if (thread.title === null) thread.title = parsed.title;
        if (parsed.dropped > 0) messagesCapped = true;
        for (const message of parsed.messages) {
          if (totalMessages >= limits.messagesMax) { messagesCapped = true; break; }
          totalMessages += 1;
          thread.messages.push(message);
          if (message.sender !== null && message.sender.length > 0) thread.senders.add(message.sender);
          for (const item of message.media) wanted.add(mediaKeyOf(item.uri));
        }
        seenFolders.add(folder);
        return true;
      };

      for await (const entry of archive.entries()) {
        if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
        const path = entry.path;
        const lower = path.toLowerCase();

        if (archive.kind === 'file') {
          const read = await readJsonEntry(entry, limits.jsonMaxBytes);
          if (!read.ok) { ctx.warn({ code: read.reason === 'too-large' ? 'content-refused' : 'entry-unreadable' }); continue; }
          if (addThread('upload', 'inbox', 1, read.value)) { recognised += 1; continue; }
          const result = parseSavedFile(read.value);
          if (result.notSaved) { ctx.warn({ code: 'entry-unreadable' }); continue; }
          recognised += 1;
          addSaved(result.posts);
          for (let i = 0; i < result.skipped; i += 1) ctx.warn({ code: 'entry-skipped' });
          if (result.truncated) ctx.warn({ code: 'message-limit' });
          continue;
        }

        const threadMatch = THREAD_PATH.exec(path);
        if (threadMatch !== null) {
          const folder = threadMatch[2]!;
          const read = await readJsonEntry(entry, limits.jsonMaxBytes);
          if (!read.ok) { ctx.warn({ code: read.reason === 'too-large' ? 'content-refused' : 'entry-unreadable' }); continue; }
          if (!addThread(folder, threadMatch[1]!.toLowerCase(), Number(threadMatch[3]), read.value)) { ctx.warn({ code: 'entry-unreadable' }); continue; }
          recognised += 1;
          continue;
        }

        if (isSavedPath(path)) {
          const read = await readJsonEntry(entry, limits.jsonMaxBytes);
          if (!read.ok) { ctx.warn({ code: read.reason === 'too-large' ? 'content-refused' : 'entry-unreadable' }); continue; }
          const result = parseSavedFile(read.value);
          if (result.notSaved) continue;
          recognised += 1;
          addSaved(result.posts);
          for (let i = 0; i < result.skipped; i += 1) ctx.warn({ code: 'entry-skipped' });
          if (result.truncated) ctx.warn({ code: 'message-limit' });
          continue;
        }

        // Media of a thread: held only while a thread that names them might still arrive, and under the budget.
        const mediaMatch = THREAD_MEDIA_PATH.exec(path);
        if (mediaMatch === null || lower.endsWith('.json') || lower.endsWith('.html')) continue;
        const folder = mediaMatch[1]!;
        const key = mediaKeyOf(path);
        if (seenFolders.has(folder) && !wanted.has(key)) continue;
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
        media.set(key, { name: safeFileName(path, 'attachment'), bytes, sha256: sha256Hex(bytes), mediaType: attachmentMediaType(bytes, null) });
        const held = heldByFolder.get(folder) ?? [];
        held.push(key);
        heldByFolder.set(folder, held);
      }

      if (recognised === 0) ctx.warn({ code: 'entry-unreadable' });
      if (messagesCapped) ctx.warn({ code: 'message-limit' });

      // Threads first (their links join the saved posts), then every bookmark once.
      const shared = new Map<string, LinkSeen & { thread: string }>();
      for (const thread of threads.values()) {
        if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
        const sourceId = `ig-dm-${sha256Hex(thread.folder).slice(0, 32)}`;
        const count = thread.participants === null ? thread.senders.size : thread.participants.length;
        if (count > 2) {
          ctx.warn({ code: 'group-thread-skipped', sourceId });
          for (const key of heldByFolder.get(thread.folder) ?? []) media.delete(key);
          continue;
        }
        await emitThread(thread, sourceId, media, shared, ctx);
        for (const key of heldByFolder.get(thread.folder) ?? []) media.delete(key);
      }

      for (const [normalized, post] of saved) {
        if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
        const link = shared.get(normalized);
        const savedDay = dayOf(post.savedAt);
        const parts = [`Saved from Instagram${post.owners.size === 0 ? '' : ` (${[...post.owners].slice(0, 3).join(', ')})`}${savedDay === null ? '' : ` on ${savedDay}`}${post.collections.length === 0 ? '' : `, in ${post.collections.slice(0, 5).join(', ')}`}.`];
        if (link !== undefined) parts.push(`Also shared in an Instagram chat${link.at === null ? '' : ` on ${new Date(link.at).toISOString().slice(0, 10)}`}.`);
        shared.delete(normalized);
        await emitBookmark(`ig-saved-${sha256Hex(`${normalized}\n${post.savedAt ?? ''}`).slice(0, 32)}`, post.url, parts.join(' '), {
          ...(post.savedAt === null ? {} : { savedAt: isoOfSeconds(post.savedAt) }),
          ...(post.owners.size === 0 ? {} : { owner: [...post.owners][0]!.slice(0, 120) }),
          ...(post.collections.length === 0 ? {} : { collections: post.collections.map((c) => c.slice(0, 120)) }),
          ...(link === undefined ? {} : { sharedBy: link.sender?.slice(0, 80) ?? null, sharedAt: link.at === null ? null : new Date(link.at).toISOString() }),
        }, post.collections[0] === undefined ? [] : [post.collections[0].slice(0, 120)], ctx);
      }
      for (const [normalized, link] of shared) {
        if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
        await emitBookmark(`ig-link-${sha256Hex(normalized).slice(0, 32)}`, link.url,
          `Shared in an Instagram chat${link.sender === null ? '' : ` by ${link.sender}`}${link.at === null ? '' : ` on ${new Date(link.at).toISOString().slice(0, 10)}`}.`,
          { ...(link.sender === null ? {} : { sender: link.sender.slice(0, 80) }), ...(link.at === null ? {} : { at: new Date(link.at).toISOString() }) }, [], ctx);
      }
    },
  };
}

async function emitBookmark(sourceId: string, url: string, body: string, sourceMeta: Record<string, unknown>, collectionPath: readonly string[], ctx: ImporterContext): Promise<void> {
  const host = hostOfUrl(url) ?? 'link';
  await ctx.emit({
    sourceId: sourceId.length > SOURCE_ID_MAX ? sourceId.slice(0, SOURCE_ID_MAX) : sourceId, type: 'bookmark', title: cleanTitle(host), url, tags: TAGS,
    body: { format: 'plain', text: body }, sourceMeta, ...(collectionPath.length === 0 ? {} : { collectionPath }),
  });
}

async function emitThread(thread: Thread, sourceId: string, media: ReadonlyMap<string, HeldMedia>, shared: Map<string, LinkSeen & { thread: string }>, ctx: ImporterContext): Promise<void> {
  const ordered = sortOldestFirst(thread.messages);
  const renderer = new ThreadRenderer(media);
  const { text, count } = threadBody(ordered, renderer);
  if (count === 0) { ctx.warn({ code: 'entry-skipped', sourceId }); return; }
  for (let i = 0; i < renderer.missing; i += 1) ctx.warn({ code: 'attachment-missing', sourceId });
  for (let i = 0; i < renderer.tooMany; i += 1) ctx.warn({ code: 'too-many-attachments', sourceId });
  for (const [key, link] of renderer.links) if (!shared.has(key)) shared.set(key, { ...link, thread: sourceId });

  const names = (thread.participants ?? [...thread.senders]).filter((name) => name.length > 0);
  const other = thread.title !== null && thread.title.trim().length > 0 ? thread.title.trim() : names.join(' and ');
  const title = cleanTitle(other.length === 0 ? 'Instagram chat' : `Instagram chat with ${other}`);
  const dated = ordered.filter((m) => m.at !== null);
  const first = ordered[0]!;
  const last = ordered[ordered.length - 1]!;
  const sourceMeta: Record<string, unknown> = {
    box: thread.box, messageCount: count, participants: names.slice(0, 10).map((n) => n.slice(0, 80)),
    ...(dated.length === 0 ? {} : { firstAt: new Date(dated[0]!.at!).toISOString(), lastAt: new Date(dated[dated.length - 1]!.at!).toISOString() }),
    firstMessage: messageHash(first), lastMessage: messageHash(last),
  };

  if (Buffer.byteLength(text, 'utf8') > NOTE_SOURCE_MAX_BYTES) {
    ctx.warn({ code: 'item-too-large', sourceId });
    await ctx.emit({
      sourceId, type: 'file', title, tags: TAGS, sourceMeta,
      attachments: [{ name: safeFileName(`${title}.md`, 'chat.md'), mediaType: 'text/markdown', role: 'original', data: Buffer.from(text, 'utf8') }],
    });
    return;
  }
  await ctx.emit({ sourceId, type: 'note', title, tags: TAGS, body: { format: 'markdown', text }, sourceMeta, attachments: renderer.attachments });
}

export const instagramImporter: ImporterPlugin = createInstagramImporter();
