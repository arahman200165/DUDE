import { normalizeUrl } from '@dude-devtools/savesphere';
import type { ImportArchive } from '../../import-archive.js';
import type { ImporterContext, ImporterPlugin } from '../../importer-types.js';
import { cleanTitle, decodeBasicEntities, isoFromEpochSeconds } from '../import-text.js';

/**
 * The browser bookmarks importer (32-SS3, Milestone 914, PD-197): the Netscape bookmark file every browser exports (`<DL>` lists of `<DT><H3>` folders and `<DT><A HREF>` links, with an optional `<DD>`
 * description). The format is old, loose HTML (tags are never closed, case varies, entities are sloppy), so it is read by a small hand-written tokenizer, not by an HTML parser: one linear scan, no DOM, no
 * regular expression over the whole file, no recursion (folders are a stack capped at 40 levels). Reading runs in the parse worker; the file is read whole (it is text, capped at 64 MiB).
 *
 * - **Folders** become collections: the nesting of `<H3>` headings is the collection path under the run's collection. An unnamed top list adds no level.
 * - **Each `<A>`** is a `bookmark` item whose address is the `HREF` as written (the framework refuses a non-`http(s)` address; an `about:`, `javascript:`, `place:`, `file:` or `feed:` link is skipped with
 *   `entry-skipped` before it gets that far). The title is the link text (the host when the text is empty), `TAGS` is split on commas into tags, `ADD_DATE` and `LAST_MODIFIED` (epoch seconds) go to
 *   `source_meta` as ISO instants, and `ICON` / `ICON_URI` (often a large data URI) is dropped. A `<DD>` description right after a link is the bookmark's note, as plain text.
 * - **Duplicates.** The source id is the URL normalized by the capture normalizer (`normalizeUrl`: tracking parameters, fragment and default port removed), which makes the item stable across exports. A
 *   second bookmark with the same normalized address in the same file is NOT staged: it is reported as `duplicate-url`, and the folder it sat in is added to the first one's `source_meta.alsoIn`.
 * - **Metadata.** Items are committed as `pending` bookmarks, so the existing link-fetch sweep (PD-190) fetches title, description and icon in the background after the commit; the import itself makes no
 *   request.
 */
const FILE_MAX_BYTES = 64 * 1024 * 1024;
const DEPTH_MAX = 40;
const TAG_MAX = 16 * 1024;
const TEXT_MAX = 4000;
const DESCRIPTION_MAX = 8000;
const ALSO_IN_MAX = 20;
const UNSUPPORTED_SCHEME = /^(?!https?:)[a-z][a-z0-9+.-]*:/i;

interface Token { kind: 'open' | 'close'; name: string; attrs: Map<string, string>; end: number }

const isNameChar = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57);

/** The tag starting at `html[start] === '<'`, or null when it is not one (a stray `<`, a comment or a declaration, which return `end` to skip them). */
function readTag(html: string, start: number): Token | { skipTo: number } | null {
  if (html.startsWith('<!--', start)) {
    const end = html.indexOf('-->', start + 4);
    return { skipTo: end < 0 ? html.length : end + 3 };
  }
  const close = html.charCodeAt(start + 1) === 47;
  let i = start + (close ? 2 : 1);
  const nameStart = i;
  while (i < html.length && isNameChar(html.charCodeAt(i))) i += 1;
  if (i === nameStart) {
    if (html.charCodeAt(start + 1) === 33 || html.charCodeAt(start + 1) === 63) {
      const end = html.indexOf('>', start);
      return { skipTo: end < 0 ? html.length : end + 1 };
    }
    return null;
  }
  const name = html.slice(nameStart, i).toLowerCase();
  const attrs = new Map<string, string>();
  const limit = Math.min(html.length, start + TAG_MAX);
  // Attributes: name, optional `=` and a quoted or bare value, until `>`.
  while (i < limit) {
    const c = html.charCodeAt(i);
    if (c === 62) return { kind: close ? 'close' : 'open', name, attrs, end: i + 1 };
    if (c <= 32 || c === 47) { i += 1; continue; }
    const attrStart = i;
    while (i < limit && html.charCodeAt(i) > 32 && html[i] !== '=' && html[i] !== '>' && html[i] !== '/') i += 1;
    const attr = html.slice(attrStart, i).toLowerCase();
    while (i < limit && html.charCodeAt(i) <= 32) i += 1;
    let value = '';
    if (html[i] === '=') {
      i += 1;
      while (i < limit && html.charCodeAt(i) <= 32) i += 1;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const endQuote = html.indexOf(quote, i + 1);
        if (endQuote < 0 || endQuote >= limit) return { skipTo: Math.min(limit, html.length) };
        value = html.slice(i + 1, endQuote);
        i = endQuote + 1;
      } else {
        const valueStart = i;
        while (i < limit && html.charCodeAt(i) > 32 && html[i] !== '>') i += 1;
        value = html.slice(valueStart, i);
      }
    }
    if (attr.length > 0 && !attrs.has(attr)) attrs.set(attr, value);
  }
  return { skipTo: limit };
}

interface Link { href: string; title: string; tags: string[]; added: string | null; modified: string | null; description: string; path: string[] }

/** Every link of a Netscape bookmark file in order, with the folder path it sits in and its `<DD>` description. Exported for the specs. */
export function scanNetscape(html: string): { links: Link[]; tooDeep: number } {
  const links: Link[] = [];
  let tooDeep = 0;
  /** One entry per open `<DL>`: the folder name it belongs to, or null for a list with no heading. */
  const lists: Array<string | null> = [];
  let pendingFolder: string | null = null;
  /** The link whose `<DD>` description is being read. */
  let describing: Link | null = null;
  let lastLink: Link | null = null;
  let i = 0;
  const n = html.length;

  /** The text of a heading or a link: up to its closing tag, with the tags inside it dropped. A tag that starts a new entry ends it too (a heading or link that was never closed). */
  const textUntil = (from: number, closeName: string): { text: string; end: number } => {
    let at = from;
    let out = '';
    while (at < n && out.length < TEXT_MAX) {
      const lt = html.indexOf('<', at);
      if (lt < 0) { out += html.slice(at); at = n; break; }
      out += html.slice(at, lt);
      const gt = html.indexOf('>', lt);
      const name = /^<\/?([a-z0-9]+)/i.exec(html.slice(lt, lt + 12))?.[1]?.toLowerCase() ?? '';
      if (html.charCodeAt(lt + 1) === 47 && name === closeName) return { text: out, end: gt < 0 ? n : gt + 1 };
      if (html.charCodeAt(lt + 1) !== 47 && (name === 'a' || name === 'h3' || name === 'dt' || name === 'dl')) return { text: out, end: lt };
      at = gt < 0 ? n : gt + 1;
    }
    return { text: out, end: at };
  };

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (describing !== null && describing.description.length < DESCRIPTION_MAX) describing.description += html.slice(i, lt < 0 ? n : lt);
    if (lt < 0) break;
    const token = readTag(html, lt);
    if (token === null) { i = lt + 1; continue; }
    if ('skipTo' in token) { i = token.skipTo; continue; }
    i = token.end;
    if (token.kind === 'close') {
      if (token.name === 'dl') { lists.pop(); describing = null; pendingFolder = null; }
      continue;
    }
    switch (token.name) {
      case 'dl':
        if (lists.length >= DEPTH_MAX) { tooDeep += 1; lists.push(null); } else lists.push(pendingFolder);
        pendingFolder = null;
        describing = null;
        break;
      case 'h1': case 'h2': case 'h3': {
        const { text, end } = textUntil(i, token.name);
        i = end;
        // Only an `<H3>` names a folder: the file's own title (`<H1>Bookmarks</H1>`) is not one.
        pendingFolder = token.name === 'h3' && text.trim().length > 0 ? decodeBasicEntities(text) : null;
        describing = null;
        break;
      }
      case 'a': {
        const { text, end } = textUntil(i, 'a');
        i = end;
        const link: Link = {
          href: decodeBasicEntities(token.attrs.get('href') ?? '').trim(),
          title: decodeBasicEntities(text),
          tags: (token.attrs.get('tags') ?? '').split(',').map((tag) => decodeBasicEntities(tag).trim()).filter((tag) => tag.length > 0),
          added: isoFromEpochSeconds(token.attrs.get('add_date')),
          modified: isoFromEpochSeconds(token.attrs.get('last_modified')),
          description: '',
          path: lists.filter((name): name is string => name !== null),
        };
        links.push(link);
        describing = null;
        lastLink = link;
        break;
      }
      case 'dd':
        describing = lastLink;
        break;
      case 'dt':
        describing = null;
        lastLink = null;
        break;
      default:
    }
  }
  for (const link of links) link.description = decodeBasicEntities(link.description).replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX);
  return { links, tooDeep };
}

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return 'Bookmark'; }
}

const supported = (href: string): boolean => href.length > 0 && !UNSUPPORTED_SCHEME.test(href);

export const bookmarksImporter: ImporterPlugin = {
  kind: 'browser-bookmarks',
  label: 'Browser bookmarks',
  accepts: ['zip', 'file'],
  async parse(archive: ImportArchive, ctx: ImporterContext): Promise<void> {
    for await (const entry of archive.entries()) {
      if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
      const name = entry.path.split('/').pop() ?? '';
      if (!/\.html?$/i.test(name) && archive.kind !== 'file') {
        if (!name.startsWith('.')) ctx.warn({ code: 'entry-skipped', sourceId: entry.path });
        for await (const chunk of entry.body()) void chunk;
        continue;
      }
      const html = await entry.text(FILE_MAX_BYTES);
      if (!/<a\s/i.test(html)) { ctx.warn({ code: 'entry-skipped', sourceId: entry.path }); continue; }
      const { links, tooDeep } = scanNetscape(html);
      for (let k = 0; k < tooDeep; k += 1) ctx.warn({ code: 'collection-depth' });
      // One item per normalized address: the first occurrence is kept, the others are reported and their folders recorded on it.
      const groups = new Map<string, { link: Link; also: string[] }>();
      for (const link of links) {
        if (!supported(link.href)) { ctx.warn({ code: 'entry-skipped' }); continue; }
        const normalized = normalizeUrl(link.href);
        if (normalized === null) { ctx.warn({ code: 'item-invalid' }); continue; }
        const group = groups.get(normalized);
        if (group === undefined) { groups.set(normalized, { link, also: [] }); continue; }
        ctx.warn({ code: 'duplicate-url', sourceId: normalized });
        const folder = link.path.join(' / ');
        if (folder.length > 0 && group.also.length < ALSO_IN_MAX && folder !== group.link.path.join(' / ') && !group.also.includes(folder)) group.also.push(folder);
      }
      for (const [normalized, { link, also }] of groups) {
        const meta: Record<string, unknown> = {};
        if (link.added !== null) meta['addedAt'] = link.added;
        if (link.modified !== null) meta['modifiedAt'] = link.modified;
        if (link.path.length > 0) meta['folder'] = link.path.join(' / ').slice(0, 500);
        if (also.length > 0) meta['alsoIn'] = also;
        await ctx.emit({
          sourceId: normalized,
          type: 'bookmark',
          title: cleanTitle(link.title.trim().length > 0 ? link.title : hostOf(normalized)),
          url: link.href,
          tags: link.tags,
          collectionPath: link.path,
          sourceMeta: meta,
          ...(link.description.length > 0 ? { body: { format: 'plain' as const, text: link.description } } : {}),
        });
      }
    }
  },
};
