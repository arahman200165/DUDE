import { precheckHtml } from '../../../processing/precheck.js';
import { escapeMarkdown, htmlToMarkdown } from '../../../processing/html-to-markdown.js';
import { importBlobHref } from '../import-text.js';

/**
 * ENML (Evernote's note markup) to Markdown (32-SS3, Milestone 914, PD-197, PD-182, PD-190). ENML is XHTML with four extra elements, and the conversion is the ALLOWLIST converter of PD-190
 * (`htmlToMarkdown`: text and Markdown syntax for a closed list of elements, never HTML) after the extra elements are replaced by private-use marker characters that survive the converter and are turned
 * into Markdown afterwards:
 *
 * - `en-todo` becomes a task item (`- [ ]` or `- [x]`) when it starts a line, and the text `[ ]` or `[x]` anywhere else;
 * - `en-media` becomes `[image: name](<link to the attachment>)` for an image and `[name](<link>)` for any other file (PD-182: the editor has no image node); a hash with no resource in the note is the text
 *   `(attachment missing)`;
 * - `en-crypt` (an encrypted block) becomes the text `[encrypted content]` and a warning: the cipher text is never kept.
 *
 * The extra elements are replaced on the raw text before any DOM exists (a bounded scan, no regular expression over the whole document), so an HTML parser never has to guess whether an unknown element
 * `<en-media ... />` is self-closed. The raw text goes through the linear pre-scan of PD-190 first, and a document it refuses is not converted. `linkedom` is loaded lazily, in the parse worker only.
 */
export interface EnmlResource {
  /** The MD5 of the resource bytes, lower-case hex: what `<en-media hash=...>` names. */
  md5: string;
  sha256: string;
  name: string;
  image: boolean;
}

export interface EnmlResult {
  markdown: string;
  /** Closed warning codes raised by the conversion (`encrypted-content`, `attachment-missing`), once each. */
  warnings: string[];
}

const OPEN = '';
const CLOSE = '';
const MARKER = /([MTC])(\d*)/g;
const TAG_MAX = 4096;
const ATTRIBUTE = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

function attributesOf(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  ATTRIBUTE.lastIndex = 0;
  for (let match = ATTRIBUTE.exec(tag); match !== null; match = ATTRIBUTE.exec(tag)) out.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? match[4] ?? '');
  return out;
}

/** The index of the `>` that ends the tag starting at `start`, honouring quotes, or -1 (a tag longer than `TAG_MAX` is not a tag). */
function tagEnd(text: string, start: number): number {
  let quote = '';
  const limit = Math.min(text.length, start + TAG_MAX);
  for (let i = start; i < limit; i += 1) {
    const ch = text[i]!;
    if (quote !== '') { if (ch === quote) quote = ''; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

interface MediaRef { hash: string; type: string; alt: string }

function replaceExtensionTags(enml: string): { text: string; media: MediaRef[]; encrypted: boolean } {
  const media: MediaRef[] = [];
  let encrypted = false;
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const lt = enml.indexOf('<en-', at);
    if (lt < 0) { out.push(enml.slice(at)); break; }
    out.push(enml.slice(at, lt));
    const end = tagEnd(enml, lt);
    const name = /^<en-(media|todo|crypt)(?=[\s/>])/.exec(enml.slice(lt, lt + 12))?.[1];
    if (end < 0 || name === undefined) {
      // `en-note` and anything unknown: keep the opening of the tag as it is and move on.
      out.push('<en-');
      at = lt + 4;
      continue;
    }
    const tag = enml.slice(lt, end + 1);
    const selfClosed = enml[end - 1] === '/';
    at = end + 1;
    if (name === 'todo') {
      out.push(`${OPEN}T${/checked\s*=\s*["']?true/i.test(tag) ? '1' : '0'}${CLOSE}`);
    } else if (name === 'media') {
      const attrs = attributesOf(tag);
      media.push({ hash: (attrs.get('hash') ?? '').toLowerCase(), type: (attrs.get('type') ?? '').toLowerCase(), alt: attrs.get('alt') ?? '' });
      out.push(`${OPEN}M${media.length - 1}${CLOSE}`);
      if (!selfClosed) {
        const close = enml.indexOf('</en-media>', at);
        if (close >= 0) at = close + '</en-media>'.length;
      }
    } else {
      encrypted = true;
      out.push(`${OPEN}C${CLOSE}`);
      if (!selfClosed) {
        const close = enml.indexOf('</en-crypt>', at);
        at = close >= 0 ? close + '</en-crypt>'.length : enml.length;
      }
    }
  }
  return { text: out.join(''), media, encrypted };
}

/** Removes the XML declaration and the doctype (neither carries content, and an HTML parser would show them as a comment node or text). */
function stripProlog(enml: string): string | null {
  let text = enml.replace(/^\s+/, '');
  if (text.startsWith('<?xml')) {
    const end = text.indexOf('?>');
    text = end < 0 ? '' : text.slice(end + 2).replace(/^\s+/, '');
  }
  if (/^<!doctype/i.test(text)) {
    const end = text.indexOf('>');
    if (end < 0) return null;
    // A doctype with an internal subset (declared entities) is not ENML.
    if (text.slice(0, end).includes('[')) return null;
    text = text.slice(end + 1);
  }
  return text;
}

function finish(markdown: string, media: readonly MediaRef[], byHash: ReadonlyMap<string, EnmlResource>, warnings: Set<string>): string {
  const replaced = markdown.replace(MARKER, (_whole, kind: string, index: string) => {
    if (kind === 'T') return index === '1' ? '[x]' : '[ ]';
    if (kind === 'C') return '[encrypted content]';
    const ref = media[Number(index)];
    const resource = ref === undefined ? undefined : byHash.get(ref.hash);
    if (ref === undefined || resource === undefined) { warnings.add('attachment-missing'); return '(attachment missing)'; }
    const label = escapeMarkdown(resource.name.slice(0, 120));
    const href = importBlobHref(resource.sha256);
    return resource.image ? `[image: ${label}](${href})` : `[${label}](${href})`;
  });
  return replaced
    .split('\n')
    .map((line) => line.replace(/^(\s*)(?:[-*]\s+)?\[( |x)\]\s*/, (_w, indent: string, state: string) => `${indent}- [${state}] `))
    .join('\n')
    // Consecutive task lines are one list.
    .replace(/^(- \[[ x]\] .*)\n\n(?=- \[[ x]\] )/gm, '$1\n');
}

/** Converts one note's ENML. Returns null when the pre-scan refuses the document or the DOM library cannot parse it. */
export async function enmlToMarkdown(enml: string, byHash: ReadonlyMap<string, EnmlResource>): Promise<EnmlResult | null> {
  const prepared = stripProlog(enml.replace(/[\uE000\uE001]/g, ''));
  if (prepared === null) return null;
  if (prepared.trim().length === 0) return { markdown: '', warnings: [] };
  if (!precheckHtml(prepared).ok) return null;
  const { text, media, encrypted } = replaceExtensionTags(prepared);
  const warnings = new Set<string>();
  if (encrypted) warnings.add('encrypted-content');
  try {
    const { parseHTML } = await import('linkedom');
    const { document } = parseHTML(`<!doctype html><html><body>${text}</body></html>`);
    const root = document.body as unknown as Node | null;
    if (root === null) return { markdown: '', warnings: [...warnings] };
    // Task markers need to know which lines they start: the converter's output is turned into list items afterwards.
    const markdown = finish(htmlToMarkdown(root).trim(), media, byHash, warnings);
    return { markdown, warnings: [...warnings] };
  } catch {
    return null;
  }
}
