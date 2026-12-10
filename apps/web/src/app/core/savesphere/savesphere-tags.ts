import type { SaveSphereTag } from '@dude-devtools/contracts/hub';
import { normalizeTagName } from '@dude-devtools/savesphere/item';
import { TAGS_PER_ITEM_MAX, TAG_NAME_MAX_LENGTH } from '@dude-devtools/savesphere/limits';

/**
 * Tag helpers (Milestone 872, pure). Tag identity is `normalizeTagName` of `@dude-devtools/savesphere` (NFC, lowercase, collapsed whitespace, no leading `#`, at most 64
 * characters, no commas or control characters), the same function the Hub applies, so what the screen shows as one tag is one tag on the Hub.
 */

export { TAGS_PER_ITEM_MAX, TAG_NAME_MAX_LENGTH };

export type TagSkipReason = 'duplicate' | 'invalid' | 'limit';

export interface TagAddResult {
  readonly tags: readonly string[];
  readonly added: readonly string[];
  readonly skipped: readonly { readonly text: string; readonly reason: TagSkipReason }[];
}

/**
 * Adds the tags typed or pasted in `raw` (comma separated; a lone comma or Enter ends one) to `current`. A name already there in any case, one that does not
 * normalize (empty, over 64 characters) and one past the 50-per-item limit are skipped and reported, never silently dropped.
 */
export function addTagsFromInput(current: readonly string[], raw: string): TagAddResult {
  const tags = [...current];
  const added: string[] = [];
  const skipped: { text: string; reason: TagSkipReason }[] = [];
  for (const piece of raw.split(',')) {
    if (piece.trim() === '') continue;
    const name = normalizeTagName(piece);
    if (name === null) skipped.push({ text: piece.trim(), reason: 'invalid' });
    else if (tags.includes(name)) skipped.push({ text: name, reason: 'duplicate' });
    else if (tags.length >= TAGS_PER_ITEM_MAX) skipped.push({ text: name, reason: 'limit' });
    else {
      tags.push(name);
      added.push(name);
    }
  }
  return { tags, added, skipped };
}

export const withoutTag = (tags: readonly string[], tag: string): readonly string[] => tags.filter((existing) => existing !== tag);

/** A sentence for what `addTagsFromInput` did not add, or null when everything went in. */
export function describeSkipped(result: TagAddResult): string | null {
  if (result.skipped.length === 0) return null;
  const limit = result.skipped.some((s) => s.reason === 'limit');
  if (limit) return `An item can have at most ${TAGS_PER_ITEM_MAX} tags.`;
  const invalid = result.skipped.find((s) => s.reason === 'invalid');
  if (invalid) return `"${invalid.text.slice(0, 40)}" is not a usable tag (up to ${TAG_NAME_MAX_LENGTH} characters, no commas).`;
  return result.added.length === 0 ? 'That tag is already on this item.' : null;
}

/** Existing tags to suggest for what is typed: names that start with it first, then those that contain it, most used first; tags already on the item are left out. */
export function suggestTags(draft: string, all: readonly SaveSphereTag[], current: readonly string[], limit = 8): readonly SaveSphereTag[] {
  const typed = normalizeTagName(draft.split(',').pop() ?? '') ?? draft.trim().replace(/^#/, '').toLowerCase();
  const pool = all.filter((tag) => !current.includes(tag.name));
  const ranked = (typed === '' ? pool : pool.filter((tag) => tag.name.includes(typed)))
    .map((tag) => ({ tag, starts: typed !== '' && tag.name.startsWith(typed) ? 0 : 1 }))
    .sort((a, b) => a.starts - b.starts || b.tag.itemCount - a.tag.itemCount || a.tag.name.localeCompare(b.tag.name));
  return ranked.slice(0, limit).map((entry) => entry.tag);
}

export type TagSort = 'name' | 'count';

/** The tags panel's list: filtered by a text and sorted by name or by how many items carry the tag. */
export function visibleTags(all: readonly SaveSphereTag[], text: string, sort: TagSort): readonly SaveSphereTag[] {
  const needle = text.trim().replace(/^#/, '').toLowerCase();
  const matching = needle === '' ? [...all] : all.filter((tag) => tag.name.includes(needle));
  return matching.sort((a, b) => (sort === 'count' ? b.itemCount - a.itemCount || a.name.localeCompare(b.name) : a.name.localeCompare(b.name)));
}

export type RenameCheck = { readonly ok: true; readonly name: string } | { readonly ok: false; readonly message: string };

/** A new name for a tag: normalized like the Hub does, different from the old one, and not taken by another tag (that would be a merge). */
export function checkTagRename(all: readonly SaveSphereTag[], tag: SaveSphereTag, raw: string): RenameCheck {
  const name = normalizeTagName(raw);
  if (name === null) return { ok: false, message: `Use 1 to ${TAG_NAME_MAX_LENGTH} characters, with no commas.` };
  if (name === tag.name) return { ok: false, message: 'That is already its name.' };
  if (all.some((other) => other.id !== tag.id && other.name === name)) return { ok: false, message: `A tag named #${name} already exists. Merge them instead.` };
  return { ok: true, name };
}

const items = (count: number): string => `${count} ${count === 1 ? 'item' : 'items'}`;

/**
 * The preview before a merge confirms: the source tag's items move to the target and the source tag is removed. The count is the tag's live items; items in the
 * trash that carry it move too, and an item that already has both just loses the source, so the number is an upper bound.
 */
export function mergePreview(source: SaveSphereTag, target: SaveSphereTag): string {
  return `Merge #${source.name} into #${target.name}? This moves up to ${items(source.itemCount)} from #${source.name} to #${target.name} (items in the trash move too) and removes #${source.name}. It cannot be undone.`;
}

/** What a finished merge says, from the count the Hub returned. */
export const mergeOutcome = (source: SaveSphereTag, target: SaveSphereTag, moved: number): string =>
  `Merged #${source.name} into #${target.name}: ${items(moved)} moved.`;
