import { precheckHtml } from '../../processing/precheck.js';
import { escapeMarkdown, htmlToMarkdown } from '../../processing/html-to-markdown.js';
import { importBlobHref } from '../importers/import-text.js';

/**
 * OneNote page HTML to Markdown (32-SS3, Milestone 918, PD-197 importer 3, PD-182, PD-190). It is the ALLOWLIST converter of PD-190 (`htmlToMarkdown`: text and Markdown syntax for a closed list of elements,
 * never HTML) after the OneNote-specific parts of the page are replaced by private-use marker characters, the way `enml.ts` does it for Evernote:
 *
 * - **Tasks.** An element whose `data-tag` lists `to-do` (OneNote writes `to-do` and `to-do:completed`, possibly with other tags: `to-do, important`) starts a task item (`- [ ]`, `- [x]`). Other note tags (`important`,
 *   `question`, ...) are ignored: their text stays as plain text.
 * - **Pictures and files.** A page's `img` carries the resource in `data-fullres-src` (the original) and `src` (a reduced copy); an `object` carries a file in `data` and its name in `data-attachment`. Each URL is
 *   `.../onenote/resources/{id}/$value`; the id is looked up among the resources the fetcher stored. A picture becomes `[image: name](<link to the stored attachment>)` and a file `[name](<link>)` (PD-182: the
 *   editor has no image node). A resource that was not stored (too large, gone) becomes the text `(attachment missing)` and a warning; a picture from any other host is never loaded and is dropped.
 * - **Layout is ignored.** OneNote positions every outline with `position:absolute` styles and `data-id` attributes; the converter reads neither, so the text comes out in document order. Tables are the converter's tables.
 *
 * The raw text goes through the linear pre-scan of PD-190 first and a page it refuses is not converted. `linkedom` is loaded lazily, in the parse worker only (the Hub never parses this HTML).
 */
export interface OneNoteResourceInfo {
  sha256: string;
  mediaType: string;
}

export interface OneNoteConversion {
  title: string | null;
  markdown: string;
  /** The resources the page body points at and that were found (their attachments are linked from the text), with the name the link carries. */
  used: Array<{ id: string; name: string }>;
  /** Closed warning codes (`attachment-missing`), once each. */
  warnings: string[];
}

const OPEN = '\uE000';
const CLOSE = '\uE001';
const MARKER = /\uE000([MTX])(\d*)\uE001/g;
const RESOURCE_URL = /\/onenote\/resources\/([^/?#'"\s]{1,512})\/\$value/i;

/** The resource id a OneNote URL names, percent-decoded, or null. */
export function resourceIdOf(url: string | null | undefined): string | null {
  if (url === null || url === undefined) return null;
  const id = RESOURCE_URL.exec(url)?.[1];
  if (id === undefined) return null;
  try { return decodeURIComponent(id); } catch { return id; }
}

/** The resource ids a page's raw HTML points at, in order of first appearance, at most `max` (a linear scan: the fetcher reads them before any DOM exists). */
export function resourceIdsIn(html: string, max = 100): string[] {
  const ids: string[] = [];
  const pattern = new RegExp(RESOURCE_URL.source, 'gi');
  for (let match = pattern.exec(html); match !== null && ids.length < max; match = pattern.exec(html)) {
    let id = match[1]!;
    try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

interface Media { name: string; sha256: string | null; image: boolean }

const extensionOfType = (type: string): string => ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp', 'image/tiff': '.tiff', 'application/pdf': '.pdf' } as Record<string, string>)[type] ?? '';

function finish(markdown: string, media: readonly Media[], warnings: Set<string>): string {
  const replaced = markdown.replace(MARKER, (_whole, kind: string, index: string) => {
    if (kind === 'T') return index === '1' ? '[x]' : '[ ]';
    if (kind === 'X') { warnings.add('attachment-missing'); return '(attachment missing)'; }
    const item = media[Number(index)];
    if (item === undefined || item.sha256 === null) { warnings.add('attachment-missing'); return '(attachment missing)'; }
    const label = escapeMarkdown(item.name.slice(0, 120));
    const href = importBlobHref(item.sha256);
    return item.image ? `[image: ${label}](${href})` : `[${label}](${href})`;
  });
  return replaced
    .split('\n')
    .map((line) => line.replace(/^(\s*)(?:[-*]\s+)?\[( |x)\]\s*/, (_w, indent: string, state: string) => `${indent}- [${state}] `))
    .join('\n')
    // Consecutive task lines are one list.
    .replace(/^(- \[[ x]\] .*)\n\n(?=- \[[ x]\] )/gm, '$1\n');
}

/** Converts one page. Returns null when the pre-scan refuses the document or the DOM library cannot parse it. */
export async function convertOneNotePage(html: string, resources: ReadonlyMap<string, OneNoteResourceInfo>): Promise<OneNoteConversion | null> {
  const prepared = html.replace(/[\uE000\uE001]/g, '');
  if (prepared.trim().length === 0) return { title: null, markdown: '', used: [], warnings: [] };
  if (!precheckHtml(prepared).ok) return null;
  const warnings = new Set<string>();
  const used: Array<{ id: string; name: string }> = [];
  const media: Media[] = [];
  try {
    const { parseHTML } = await import('linkedom');
    const { document } = parseHTML(prepared);
    const body = document.body as unknown as (Node & Element) | null;
    const title = document.querySelector('title')?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
    if (body === null) return { title: title === '' ? null : title, markdown: '', used, warnings: [] };

    const markerNode = (text: string): Node => document.createTextNode(text) as unknown as Node;
    const useResource = (id: string | null, name: string, image: boolean): string => {
      const info = id === null ? undefined : resources.get(id);
      if (info === undefined) return `${OPEN}X${CLOSE}`;
      if (id !== null && !used.some((u) => u.id === id)) used.push({ id, name });
      media.push({ name, sha256: info.sha256, image });
      return `${OPEN}M${media.length - 1}${CLOSE}`;
    };

    let counter = 0;
    for (const el of Array.from(body.querySelectorAll('img'))) {
      const full = el.getAttribute('data-fullres-src');
      const src = el.getAttribute('src');
      const id = resourceIdOf(full) ?? resourceIdOf(src);
      counter += 1;
      if (id === null) { el.remove(); continue; } // a picture from anywhere else is never loaded
      const info = resources.get(id);
      const alt = (el.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim();
      const name = alt.length > 0 ? alt.slice(0, 120) : `image-${counter}${extensionOfType(info?.mediaType ?? '')}`;
      el.replaceWith(markerNode(useResource(id, name, true)));
    }
    for (const el of Array.from(body.querySelectorAll('object'))) {
      const id = resourceIdOf(el.getAttribute('data'));
      counter += 1;
      const name = (el.getAttribute('data-attachment') ?? '').replace(/\s+/g, ' ').trim() || `file-${counter}`;
      if (id === null) { el.remove(); continue; }
      el.replaceWith(markerNode(useResource(id, name, false)));
    }
    for (const el of Array.from(body.querySelectorAll('[data-tag]'))) {
      const tags = (el.getAttribute('data-tag') ?? '').toLowerCase().split(',').map((t) => t.trim());
      const todo = tags.find((t) => t.startsWith('to-do'));
      if (todo === undefined) continue;
      el.insertBefore(markerNode(`${OPEN}T${todo.includes('completed') ? '1' : '0'}${CLOSE}`), el.firstChild);
    }
    const markdown = finish(htmlToMarkdown(body).trim(), media, warnings);
    return { title: title === '' ? null : title, markdown, used, warnings: [...warnings] };
  } catch {
    return null;
  }
}
