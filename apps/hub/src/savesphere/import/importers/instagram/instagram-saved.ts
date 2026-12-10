import { normalizeUrl } from '@dude-devtools/savesphere';
import { epochSecondsOf, fixMojibake, isRecord, textOf } from '../json-input.js';
import type { JsonRecord } from '../json-input.js';

/**
 * Saved posts in an Instagram JSON export (32-SS3, Milestone 916, PD-197 importer 6). Instagram has written the saved-posts file in several shapes over the years and an export may hold any of them, so the
 * reader looks for the same three facts (an address, a saved time, optionally an owner and a collection) in every shape it knows and ignores the rest:
 *
 * - the classic form: `{ "saved_saved_media": [ { "title": "<owner>", "string_list_data": [ { "href": "...", "timestamp": 1700000000 } ] } ] }`;
 * - the `string_map_data` form: `{ "title": "<owner>", "string_map_data": { "Saved on": { "href": "...", "timestamp": 1700000000 } } }`;
 * - the `label_values` form of the newer exports: a top-level list of `{ "timestamp": ..., "label_values": [ { "label": "URL", "value": "...", "href": "..." }, ... ] }`;
 * - `saved_collections.json`: an entry titled "Collections" whose `Name` is a collection opens that collection, and the entries after it belong to it; an entry may also name its collection itself
 *   (a `Collection` label).
 *
 * Everything here is a pure function over parsed JSON with bounded loops and a bounded depth, so a wrong type or a huge array yields fewer posts, never an exception.
 */
export interface SavedPost {
  /** The address as the export wrote it. */
  url: string;
  normalized: string;
  /** Epoch seconds, or null. */
  savedAt: number | null;
  owner: string | null;
  collection: string | null;
}

export const SAVED_ENTRIES_MAX = 500_000;
const KEYS_MAX = 64;
const DEPTH_MAX = 4;
const NAME_MAX = 200;

const NOT_A_POST: ReadonlySet<string> = new Set(['owner', 'username', 'author', 'account', 'name', 'collection', 'collection name', 'saved collection']);

const isHttp = (value: unknown): value is string => typeof value === 'string' && /^https?:\/\//i.test(value.trim()) && value.length <= 8192;

interface Found { href: string; at: number | null }

/** The first address in a `{ href, value, timestamp }` record. */
function addressOf(record: JsonRecord): { href: string; at: number | null } | null {
  const href = isHttp(record['href']) ? record['href'] : isHttp(record['value']) ? record['value'] : isHttp(record['url']) ? record['url'] : null;
  return href === null ? null : { href: href.trim(), at: epochSecondsOf(record['timestamp']) };
}

/** Every address an entry holds, in every shape the export has used, each with its own time when it has one. */
function collectAddresses(entry: JsonRecord, depth: number, out: Found[]): void {
  const direct = addressOf(entry);
  if (direct !== null) out.push(direct);
  if (depth >= DEPTH_MAX) return;
  const list = entry['string_list_data'];
  if (Array.isArray(list)) for (const item of list.slice(0, KEYS_MAX)) if (isRecord(item)) { const found = addressOf(item); if (found !== null) out.push(found); }
  const map = entry['string_map_data'];
  if (isRecord(map)) for (const key of Object.keys(map).slice(0, KEYS_MAX)) { const item = map[key]; if (isRecord(item)) { const found = addressOf(item); if (found !== null) out.push(found); } }
  const labels = entry['label_values'];
  if (Array.isArray(labels)) {
    for (const item of labels.slice(0, KEYS_MAX)) {
      if (!isRecord(item)) continue;
      // A profile link next to the post (the owner, the collection) is not the post.
      const label = textOf(item['label'], 80)?.toLowerCase() ?? '';
      if (!NOT_A_POST.has(label)) { const found = addressOf(item); if (found !== null) out.push(found); }
      const dict = item['dict'];
      if (Array.isArray(dict)) for (const inner of dict.slice(0, KEYS_MAX)) if (isRecord(inner)) collectAddresses(inner, depth + 1, out);
    }
  }
}

/** The text of the first labelled value whose label is one of `names` (`label_values`), or the value of the named key of `string_map_data`. */
function labelled(entry: JsonRecord, names: readonly string[]): string | null {
  const map = entry['string_map_data'];
  if (isRecord(map)) {
    for (const name of names) {
      const item = map[name];
      if (isRecord(item)) { const value = textOf(item['value'], NAME_MAX); if (value !== null && value.trim().length > 0) return fixMojibake(value.trim()); }
    }
  }
  const labels = entry['label_values'];
  if (Array.isArray(labels)) {
    for (const item of labels.slice(0, KEYS_MAX)) {
      if (!isRecord(item)) continue;
      const label = textOf(item['label'], 80);
      if (label === null || !names.some((name) => name.toLowerCase() === label.toLowerCase())) continue;
      const value = textOf(item['value'], NAME_MAX);
      if (value !== null && value.trim().length > 0) return fixMojibake(value.trim());
    }
  }
  return null;
}

const COLLECTION_LABELS = ['Collection', 'Collection name', 'Saved collection'] as const;
const OWNER_LABELS = ['Owner', 'Username', 'Author', 'Account'] as const;

/** The entries of a saved file's top-level value: the known list keys, or the document itself when it is a list. */
function entriesOf(root: unknown): unknown[] | null {
  if (Array.isArray(root)) return root;
  if (!isRecord(root)) return null;
  for (const key of ['saved_saved_media', 'saved_saved_collections', 'saved_posts', 'saved_collections']) {
    const value = root[key];
    if (Array.isArray(value)) return value;
  }
  return null;
}

export interface SavedParse { posts: SavedPost[]; /** Entries that held no usable address (a collection header is not one of them). */ skipped: number; /** More entries than the cap. */ truncated: boolean; /** The document is not a saved-posts file. */ notSaved: boolean }

export function parseSavedFile(root: unknown): SavedParse {
  const entries = entriesOf(root);
  if (entries === null) return { posts: [], skipped: 0, truncated: false, notSaved: true };
  const posts: SavedPost[] = [];
  let skipped = 0;
  let current: string | null = null;
  const count = Math.min(entries.length, SAVED_ENTRIES_MAX);
  for (let i = 0; i < count; i += 1) {
    const entry = entries[i];
    if (!isRecord(entry)) { skipped += 1; continue; }
    const found: Found[] = [];
    collectAddresses(entry, 0, found);
    const title = textOf(entry['title'], NAME_MAX);
    if (found.length === 0) {
      // A collection header: the title "Collections" with the collection's name.
      const name = labelled(entry, ['Name']);
      if (name !== null) { current = name; continue; }
      skipped += 1;
      continue;
    }
    const collection = labelled(entry, COLLECTION_LABELS) ?? current;
    const owner = labelled(entry, OWNER_LABELS) ?? (title !== null && title.trim().length > 0 && title !== 'Collections' ? fixMojibake(title.trim()) : null);
    const entryAt = epochSecondsOf(entry['timestamp']);
    for (const address of found) {
      const normalized = normalizeUrl(address.href);
      if (normalized === null) { skipped += 1; continue; }
      posts.push({ url: address.href, normalized, savedAt: address.at ?? entryAt, owner, collection });
    }
  }
  return { posts, skipped, truncated: entries.length > SAVED_ENTRIES_MAX, notSaved: false };
}

/** Whether an archive path is one of the saved-posts files (the specific file names Instagram uses, or anything under a `saved` folder), outside the messages. */
export function isSavedPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (!lower.endsWith('.json') || /(^|\/)messages\//.test(lower)) return false;
  return /(^|\/)(saved_saved_media|saved_posts|saved_collections|saved_posts_\d+)\.json$/.test(lower) || /(^|\/)saved\/[^/]+\.json$/.test(lower);
}
