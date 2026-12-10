import { hostOfUrl, normalizeUrl } from '@dude-devtools/savesphere';
import type { ImportArchive } from '../../import-archive.js';
import type { ImporterContext, ImporterPlugin } from '../../importer-types.js';
import { cleanTitle, sha256Hex } from '../import-text.js';
import { isRecord, readJsonEntry, textOf } from '../json-input.js';
import { TIKTOK_IMPORT_KIND, isTikTokShortLink } from './tiktok-links.js';

/**
 * The TikTok JSON archive importer (32-SS3, Milestone 916, PD-197 importer 7): the data TikTok gives you as JSON (`user_data.json`, `user_data_tiktok.json`, or the same sections as files under
 * `Activity/`; a zip of them or one JSON file). It reads the two lists that are the owner's own picks and leaves the rest of the export alone:
 *
 * - **Favorite Videos** (`Favorite Videos` > `FavoriteVideoList`) and the **Like List** (`Like List` > `ItemFavoriteList`, the name TikTok gives the likes): each `{ Date, Link }` is one `bookmark`. A video
 *   in both lists is ONE bookmark with both tags. Tags: `tiktok`, `tiktok-favorites`, `tiktok-likes`; the date of each list is kept in `source_meta` (`favoritedAt`, `likedAt`); the address is the Link as
 *   written. The source id is a hash of the normalized address, so a re-export is the same item.
 * - **Favorite collections and shopping** sections that hold anything are skipped and counted as `list-skipped`.
 * - **Short links** (`vm.tiktok.com`, `vt.tiktok.com`, `tiktok.com/t/`) are staged as they are and counted as `short-link-pending`: this importer fetches NOTHING. After the commit the throttled job
 *   `import.resolve-links` (`import-short-links.ts`) follows them through the SSRF-safe fetcher to the real video page and folds duplicates into the bookmark the library already has.
 * - **Safe.** One JSON file is read under a byte cap, then walked by a bounded, type-checked search (depth at most 8, at most 200 keys per object, at most 1,000,000 entries): a wrong type, a huge list or
 *   a deeply nested value yields fewer bookmarks or a warning, never an exception.
 */
export interface TikTokLimits {
  /** Bytes of one JSON file. */
  jsonMaxBytes: number;
  /** Entries over every list. */
  entriesMax: number;
}

const MiB = 1024 * 1024;
export const TIKTOK_DEFAULT_LIMITS: Readonly<TikTokLimits> = { jsonMaxBytes: 128 * MiB, entriesMax: 1_000_000 };

const DEPTH_MAX = 8;
const KEYS_MAX = 200;

type ListKind = 'favorites' | 'likes';
const LIST_KEYS: Readonly<Record<string, ListKind>> = {
  favoritevideos: 'favorites', favoritevideolist: 'favorites', likelist: 'likes', itemfavoritelist: 'likes', likedvideos: 'likes', likedvideolist: 'likes',
};
const LIST_TAGS: Readonly<Record<ListKind, string>> = { favorites: 'tiktok-favorites', likes: 'tiktok-likes' };
const LIST_VERBS: Readonly<Record<ListKind, string>> = { favorites: 'Favorited', likes: 'Liked' };
const normalizeKey = (key: string): string => key.toLowerCase().replace(/[^a-z]/g, '');
const isSkippedList = (key: string): boolean => key.startsWith('favoritecollection') || key.includes('shopping');
const isNonEmpty = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : isRecord(value) && Object.keys(value).length > 0);

interface Chosen { url: string; normalized: string; lists: Map<ListKind, string | null> }

/** `2024-01-02 03:04:05` (UTC, as TikTok writes it) or an ISO instant, as an ISO instant, else null. */
export function tiktokDateOf(value: unknown): string | null {
  const text = textOf(value, 40);
  if (text === null) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(text.trim());
  if (match === null) return null;
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4] ?? '00'}:${match[5] ?? '00'}:${match[6] ?? '00'}Z`);
  const year = date.getUTCFullYear();
  return Number.isFinite(date.getTime()) && year >= 2015 && year <= 2100 ? date.toISOString() : null;
}

const linkOf = (entry: Record<string, unknown>): string | null => {
  for (const key of ['Link', 'link', 'VideoLink', 'videoLink', 'Url', 'url', 'URL']) {
    const value = textOf(entry[key], 8192);
    if (value !== null && /^https?:\/\//i.test(value.trim())) return value.trim();
  }
  return null;
};
const dateField = (entry: Record<string, unknown>): unknown => entry['Date'] ?? entry['date'] ?? entry['DateTime'];

export function createTikTokImporter(overrides: Partial<TikTokLimits> = {}): ImporterPlugin {
  const limits: TikTokLimits = { ...TIKTOK_DEFAULT_LIMITS, ...overrides };
  return {
    kind: TIKTOK_IMPORT_KIND,
    label: 'TikTok',
    accepts: ['zip', 'file'],
    async parse(archive: ImportArchive, ctx: ImporterContext): Promise<void> {
      const picks = new Map<string, Chosen>();
      let entries = 0;
      let capped = false;
      let recognised = false;

      const addEntry = (kind: ListKind, entry: unknown): void => {
        if (!isRecord(entry)) { ctx.warn({ code: 'entry-skipped' }); return; }
        const url = linkOf(entry);
        const normalized = url === null ? null : normalizeUrl(url);
        if (url === null || normalized === null) { ctx.warn({ code: 'entry-skipped' }); return; }
        const date = tiktokDateOf(dateField(entry));
        const have = picks.get(normalized);
        if (have === undefined) { picks.set(normalized, { url, normalized, lists: new Map([[kind, date]]) }); return; }
        const earlier = have.lists.get(kind);
        if (!have.lists.has(kind) || (date !== null && (earlier === null || earlier === undefined || date < earlier))) have.lists.set(kind, date);
      };

      // A bounded walk: the lists are found by their keys wherever they sit (the layout has moved between exports), never by recursion without a limit.
      const visit = (node: unknown, list: ListKind | null, depth: number): void => {
        if (depth > DEPTH_MAX) return;
        if (Array.isArray(node)) {
          if (list === null) return;
          for (const item of node) {
            if (entries >= limits.entriesMax) { capped = true; return; }
            entries += 1;
            addEntry(list, item);
          }
          return;
        }
        if (!isRecord(node)) return;
        const keys = Object.keys(node);
        for (const key of keys.slice(0, KEYS_MAX)) {
          const normalized = normalizeKey(key);
          const value = node[key];
          if (isSkippedList(normalized)) { if (isNonEmpty(value)) ctx.warn({ code: 'list-skipped' }); continue; }
          visit(value, LIST_KEYS[normalized] ?? list, depth + 1);
        }
      };

      for await (const entry of archive.entries()) {
        if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
        if (!entry.path.toLowerCase().endsWith('.json') && archive.kind !== 'file') continue;
        const read = await readJsonEntry(entry, limits.jsonMaxBytes);
        if (!read.ok) { ctx.warn({ code: read.reason === 'too-large' ? 'content-refused' : 'entry-unreadable' }); continue; }
        const before = picks.size + entries;
        visit(read.value, null, 0);
        if (picks.size + entries > before) recognised = true;
      }
      if (!recognised) ctx.warn({ code: 'entry-unreadable' });
      if (capped) ctx.warn({ code: 'message-limit' });

      for (const pick of picks.values()) {
        if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
        const sourceId = `tt-${sha256Hex(pick.normalized).slice(0, 32)}`;
        if (isTikTokShortLink(pick.url)) ctx.warn({ code: 'short-link-pending', sourceId });
        const kinds = [...pick.lists.keys()].sort();
        const sourceMeta: Record<string, unknown> = { lists: kinds };
        const sentences: string[] = [];
        for (const kind of kinds) {
          const date = pick.lists.get(kind) ?? null;
          if (date !== null) sourceMeta[kind === 'favorites' ? 'favoritedAt' : 'likedAt'] = date;
          sentences.push(`${LIST_VERBS[kind]} on TikTok${date === null ? '' : ` on ${date.slice(0, 10)}`}.`);
        }
        await ctx.emit({
          sourceId, type: 'bookmark', title: cleanTitle(hostOfUrl(pick.url) ?? 'link'), url: pick.url,
          tags: ['tiktok', ...kinds.map((kind) => LIST_TAGS[kind])], body: { format: 'plain', text: sentences.join(' ') }, sourceMeta,
        });
      }
    },
  };
}

export const tiktokImporter: ImporterPlugin = createTikTokImporter();
