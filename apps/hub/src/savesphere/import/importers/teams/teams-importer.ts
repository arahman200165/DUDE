import { hostOfUrl } from '@dude-devtools/savesphere';
import { NOTE_SOURCE_MAX_BYTES } from '@dude-devtools/savesphere-doc/markdown-to-doc';
import type { ArchiveEntry, ImportArchive } from '../../import-archive.js';
import type { ImporterContext, ImporterPlugin } from '../../importer-types.js';
import { SNAPSHOT_MANIFEST_MAX_BYTES, SNAPSHOT_MANIFEST_PATH, SNAPSHOT_MESSAGES_MAX_BYTES, SNAPSHOT_MESSAGES_PATH } from '../../graph/graph-snapshot.js';
import type { SnapshotManifest, SnapshotMessage } from '../../graph/graph-snapshot.js';
import { cleanTitle, safeFileName, sha256Hex } from '../import-text.js';
import { isRecord, readJsonEntry, textOf } from '../json-input.js';
import { isoOf, parseTeamsExport } from './teams-export.js';
import { renderTeamsConversation } from './teams-render.js';
import type { TeamsMessage } from './teams-render.js';

/**
 * The Microsoft Teams importer (32-SS3, Milestone 918, PD-197 importer 5, PD-192, PD-182, PD-204). Two inputs, one result shape (a conversation is a NOTE, its messages oldest first, one section per day):
 *
 * - **Work or school accounts through Graph.** The run's fetch (`graph/graph-import.ts`) read the self-chat ("notes to yourself") over Graph and handed it over as a snapshot (`graph/graph-snapshot.ts`:
 *   `graph/manifest.json`, then `graph/messages.json`). One note for the whole chat. Not an upload: Graph has no Teams chat API for personal accounts (PD-192), and the Hub offers this path only from a linked
 *   work or school connection.
 * - **Personal accounts: the data export file only.** `messages.json` (a ZIP of the export or the one file; `teams-export.ts` reads it tolerantly). ONE NOTE PER CONVERSATION (every conversation of the file; the
 *   preview lists the counts).
 *
 * Links in message text become `bookmark` items (deduplicated by normalized address, committed pending for the link-fetch sweep); an attachment is a link to where Teams keeps it. Forwarded mail goes
 * through the mail pipeline already. A conversation over 2 MiB of Markdown is a `file` item with the text as its original and the warning `item-too-large` (PD-204). Warnings carry a short id, never a name.
 */
export const TEAMS_KIND = 'teams';
const SOURCE_ID_MAX = 512;

async function* withFirst(first: ArchiveEntry, rest: AsyncGenerator<ArchiveEntry, void, undefined>): AsyncGenerator<ArchiveEntry, void, undefined> {
  yield first;
  yield* rest;
}

interface ConversationInput {
  sourceId: string;
  title: string;
  messages: readonly TeamsMessage[];
  meta: Record<string, unknown>;
}

async function emitConversation(ctx: ImporterContext, input: ConversationInput): Promise<void> {
  const { sourceId, title } = input;
  const text = await renderTeamsConversation(input.messages);
  for (let i = 0; i < Math.min(text.unreadable, 1000); i += 1) ctx.warn({ code: 'message-unparseable', sourceId });
  if (text.count === 0) { ctx.warn({ code: 'entry-skipped', sourceId }); return; }
  const sourceMeta: Record<string, unknown> = { ...input.meta, messageCount: text.count, ...(text.firstAt === null ? {} : { firstAt: text.firstAt }), ...(text.lastAt === null ? {} : { lastAt: text.lastAt }) };
  if (Buffer.byteLength(text.markdown, 'utf8') > NOTE_SOURCE_MAX_BYTES) {
    ctx.warn({ code: 'item-too-large', sourceId });
    await ctx.emit({
      sourceId, type: 'file', title, sourceMeta,
      attachments: [{ name: safeFileName(`${title}.md`, 'teams-chat.md'), mediaType: 'text/markdown', role: 'original', data: Buffer.from(text.markdown, 'utf8') }],
    });
  } else {
    await ctx.emit({ sourceId, type: 'note', title, body: { format: 'markdown', text: text.markdown }, sourceMeta });
  }
  for (const [key, link] of text.links) {
    if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
    const id = `link-${key}`;
    await ctx.emit({
      sourceId: id.length > SOURCE_ID_MAX ? `link-h-${sha256Hex(key).slice(0, 40)}` : id,
      type: 'bookmark', title: cleanTitle(hostOfUrl(link.url) ?? 'link'), url: link.url,
      body: { format: 'plain', text: `Shared in a Microsoft Teams chat${link.sender === null ? '' : ` by ${link.sender}`}${link.at === null ? '' : ` on ${link.at.slice(0, 10)}`}.` },
      sourceMeta: { ...(link.sender === null ? {} : { sender: link.sender.slice(0, 80) }), ...(link.at === null ? {} : { at: link.at }) },
    });
  }
}

const isManifest = (value: unknown): value is SnapshotManifest =>
  isRecord(value) && value['v'] === 1 && (value['kind'] === 'teams' || value['kind'] === 'onenote') && (value['account'] === 'personal' || value['account'] === 'work') && typeof value['accountRef'] === 'string' && /^[0-9a-f]{8,64}$/.test(value['accountRef']);

function snapshotMessage(raw: unknown): TeamsMessage | null {
  if (!isRecord(raw)) return null;
  const id = textOf(raw['id'], 256);
  const content = textOf(raw['content'], 512 * 1024);
  if (id === null || content === null) return null;
  const attachments: Array<{ name: string; url: string | null }> = [];
  if (Array.isArray(raw['attachments'])) {
    for (const item of raw['attachments'].slice(0, 20)) {
      if (isRecord(item)) attachments.push({ name: textOf(item['name'], 200) ?? 'attachment', url: textOf(item['url'], 2048) });
    }
  }
  const html = raw['contentType'] === 'html';
  return { id, at: isoOf(raw['at']), sender: null, html: html ? content : null, text: html ? null : content, attachments };
}

async function parseSnapshot(manifestEntry: ArchiveEntry, rest: AsyncGenerator<ArchiveEntry, void, undefined>, ctx: ImporterContext): Promise<void> {
  const read = await readJsonEntry(manifestEntry, SNAPSHOT_MANIFEST_MAX_BYTES);
  if (!read.ok || !isManifest(read.value) || read.value.kind !== 'teams') { ctx.warn({ code: 'entry-unreadable' }); return; }
  const manifest = read.value;
  for await (const entry of rest) {
    if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
    if (entry.path !== SNAPSHOT_MESSAGES_PATH) continue;
    const messages = await readJsonEntry(entry, SNAPSHOT_MESSAGES_MAX_BYTES);
    if (!messages.ok || !Array.isArray(messages.value)) { ctx.warn({ code: 'entry-unreadable' }); return; }
    const list: TeamsMessage[] = [];
    for (const raw of messages.value) { const message = snapshotMessage(raw); if (message !== null) list.push(message); }
    await emitConversation(ctx, {
      sourceId: `teams-self-${manifest.accountRef.slice(0, 16)}`, title: 'Microsoft Teams: notes to self', messages: list, meta: { teams: { source: 'graph', chat: 'self' } },
    });
    return;
  }
  ctx.warn({ code: 'entry-unreadable' });
}

async function parseExport(entries: AsyncIterable<ArchiveEntry>, archive: ImportArchive, ctx: ImporterContext): Promise<void> {
  let found = 0;
  for await (const entry of entries) {
    if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
    const name = entry.path.split('/').pop() ?? entry.path;
    if (archive.kind === 'zip' && !/\.json$/i.test(name)) { ctx.warn({ code: 'entry-skipped' }); continue; }
    const read = await readJsonEntry(entry, SNAPSHOT_MESSAGES_MAX_BYTES);
    if (!read.ok) { ctx.warn({ code: read.reason === 'too-large' ? 'content-refused' : archive.kind === 'file' ? 'entry-unreadable' : 'entry-skipped' }); continue; }
    const conversations = parseTeamsExport(read.value);
    if (conversations === null) { ctx.warn({ code: archive.kind === 'file' ? 'entry-unreadable' : 'entry-skipped' }); continue; }
    for (const conversation of conversations) {
      found += 1;
      if (conversation.skipped > 0) ctx.warn({ code: 'entry-skipped', sourceId: `teams-chat-${sha256Hex(conversation.id).slice(0, 32)}` });
      await emitConversation(ctx, {
        sourceId: `teams-chat-${sha256Hex(conversation.id).slice(0, 32)}`,
        title: cleanTitle(conversation.name === null || conversation.name.trim().length === 0 ? 'Microsoft Teams chat' : `Microsoft Teams: ${conversation.name}`),
        messages: conversation.messages, meta: { teams: { source: 'export' } },
      });
    }
  }
  if (found === 0) ctx.warn({ code: 'entry-unreadable' });
}

export const teamsImporter: ImporterPlugin = {
  kind: TEAMS_KIND,
  label: 'Microsoft Teams',
  accepts: ['zip', 'file'],
  async parse(archive: ImportArchive, ctx: ImporterContext): Promise<void> {
    const iterator = archive.entries();
    const first = await iterator.next();
    if (first.done === true) { ctx.warn({ code: 'entry-unreadable' }); return; }
    if (archive.kind === 'zip' && first.value.path === SNAPSHOT_MANIFEST_PATH) { await parseSnapshot(first.value, iterator, ctx); return; }
    await parseExport(withFirst(first.value, iterator), archive, ctx);
  },
};
