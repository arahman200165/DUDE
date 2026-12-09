/**
 * The allowlist HTML-to-Markdown converter (32-SS3, Milestone 896 part B, PD-190). It is the ONLY sanitizer of captured web pages, and it is one because of how it works: it walks a DOM and
 * emits TEXT and Markdown syntax for a closed list of known elements, never HTML. An element it does not know contributes its children's text; an element in `SKIP` contributes nothing, not
 * even its text. A link or image target is kept only when, after control characters and whitespace are stripped (browsers ignore them inside a scheme: `jav\tascript:`) and the value is resolved
 * against the page URL, it is an absolute `http` or `https` URL (`mailto` for links). Text is escaped so it cannot become HTML, an entity, a link or a heading marker in a renderer. Nothing
 * stores or serves HTML (the output is text), so mutation XSS does not apply, and DOMPurify is not used (it fails open on `linkedom`, which is the DOM the child process builds).
 *
 * Images are never loaded and never kept as images: the editor has no image node (PD-182), so an image becomes a link `[image: name](https://...)` to its original `http(s)` URL; a `data:`,
 * relative-unresolvable or any other source is dropped, and so is a tracking pixel (a declared width or height of 1 or less).
 *
 * The walk stops at 150 nested levels and returns the remaining text flattened (no stack overflow on a hostile document); a document that deep is refused by the pre-scan anyway (400).
 * Code blocks (`pre`) hold their text verbatim inside a fence longer than any backtick run in them, so a `<` inside a fence is literal text, not markup.
 */
export const MAX_DEPTH = 150;
const LINK_SCHEMES: readonly string[] = ['http:', 'https:', 'mailto:'];
const IMAGE_SCHEMES: readonly string[] = ['http:', 'https:'];
const URL_MAX_LENGTH = 2048;
const IMAGE_NAME_MAX = 120;

/** Elements whose content never reaches the output, not even as text. */
const SKIP = new Set([
  'script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed', 'svg', 'math', 'select', 'option', 'textarea', 'button', 'input', 'head', 'title', 'link', 'meta', 'form', 'canvas',
  'audio', 'video', 'source', 'track', 'frame', 'frameset', 'applet', 'base', 'datalist', 'dialog', 'map', 'area', 'param', 'picture-source',
]);
/** Elements that start and end a block (a blank line before and after). Everything else unknown flows inline. */
const BLOCK = new Set(['div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'nav', 'figure', 'figcaption', 'details', 'summary', 'dl', 'dt', 'dd', 'address', 'fieldset', 'hgroup', 'center']);

const CONTROL_AND_SPACE = /[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060\ufeff]+/g;

/** A resolved absolute URL when the value is an allowed one, else `''`. Parentheses, angle brackets, quotes and backticks are percent-encoded so the URL cannot end its Markdown link early. */
export function safeUrl(value: string, schemes: readonly string[], base: string | undefined): string {
  const stripped = value.replace(CONTROL_AND_SPACE, '');
  if (stripped.length === 0 || stripped.length > URL_MAX_LENGTH * 2) return '';
  let url: URL;
  try {
    url = base === undefined ? new URL(stripped) : new URL(stripped, base);
  } catch {
    return '';
  }
  if (!schemes.includes(url.protocol)) return '';
  if (url.protocol !== 'mailto:' && (url.username !== '' || url.password !== '')) return '';
  const href = url.href.replace(/[()<>"'`\\]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
  return href.length > URL_MAX_LENGTH ? '' : href;
}

/** Escapes text so a renderer shows it literally: Markdown punctuation, `<` and `&` (no HTML or entity), and a leading list, quote or heading marker. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_[\]<>&~|])/g, '\\$1');
}

const collapse = (text: string): string => text.replace(/\s+/g, ' ');
const longestRun = (text: string, char: string): number => {
  let longest = 0;
  let current = 0;
  for (const c of text) { current = c === char ? current + 1 : 0; if (current > longest) longest = current; }
  return longest;
};

function imageName(alt: string | null, src: string): string {
  const fromAlt = alt === null ? '' : collapse(alt).trim();
  if (fromAlt.length > 0) return fromAlt.slice(0, IMAGE_NAME_MAX);
  try {
    const last = new URL(src).pathname.split('/').filter((part) => part.length > 0).pop();
    if (last !== undefined) {
      const decoded = decodeURIComponent(last).replace(/[^\p{L}\p{N}._ -]/gu, '').slice(0, IMAGE_NAME_MAX);
      if (decoded.length > 0) return decoded;
    }
  } catch { /* a malformed escape: fall through */ }
  return 'image';
}

const isTrackingPixel = (el: Element): boolean => {
  for (const name of ['width', 'height']) {
    const value = el.getAttribute(name);
    if (value !== null && /^\s*[01](\.0*)?\s*(px)?\s*$/i.test(value)) return true;
  }
  return false;
};

/** The text of a subtree for code: text nodes in order, `br` as a newline, and nothing from a skipped element (a `script` inside a `pre` is not code). Iterative, so depth cannot overflow the stack. */
function collectText(root: Node): string {
  let out = '';
  const stack: Node[] = Array.from(root.childNodes).reverse();
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.nodeType === 3) { out += n.nodeValue ?? ''; continue; }
    if (n.nodeType !== 1) continue;
    const tag = n.nodeName.toLowerCase();
    if (SKIP.has(tag)) continue;
    if (tag === 'br') { out += '\n'; continue; }
    const kids = n.childNodes;
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]!);
  }
  return out;
}

/** A message's inline image the caller has stored as an attachment (mail, 32-SS3 Milestone 905): `href` is a link the CALLER built (a Hub blob path), `name` the file name used when the image has no alt text. */
export interface CidImage {
  href: string;
  name: string;
}

export interface ConvertOptions {
  /** The page URL: relative links and images are resolved against it. Without it only absolute URLs survive. */
  baseUrl?: string;
  /**
   * Inline images of a mail message by Content-ID (lower case, no angle brackets). An `img` whose `src` is `cid:<id>` becomes `[image: name](href)` when the id is here and is dropped when
   * it is not; without this map every `cid:` source is dropped, as any other non-http(s) source is. The map's `href` values are trusted (the caller made them), nothing from the HTML reaches them.
   */
  cidImages?: ReadonlyMap<string, CidImage>;
}

/** The Content-ID a `cid:` URL names: the part after `cid:`, percent-decoded when possible, without angle brackets, lower case. */
export function cidOf(src: string): string | null {
  const stripped = src.replace(CONTROL_AND_SPACE, '');
  if (!/^cid:/i.test(stripped)) return null;
  let id = stripped.slice(4);
  try { id = decodeURIComponent(id); } catch { /* keep the raw text */ }
  return id.replace(/^<|>$/g, '').toLowerCase();
}

/** Converts a DOM subtree to Markdown. `root` is a DOM node (the live element Readability returns, or a document body). */
export function htmlToMarkdown(root: Node, options: ConvertOptions = {}): string {
  const base = options.baseUrl;
  function inline(n: Node, ctx: Ctx): string {
    let s = '';
    for (const c of Array.from(n.childNodes)) s += node(c, ctx);
    return collapse(s).trim();
  }

  interface Ctx { depth: number }

  function node(n: Node, ctx: Ctx): string {
    if (n.nodeType === 3) {
      const value = n.nodeValue ?? '';
      return escapeMarkdown(collapse(value));
    }
    if (n.nodeType !== 1) return '';
    const el = n as Element;
    const tag = el.nodeName.toLowerCase();
    if (SKIP.has(tag)) return '';
    if (ctx.depth > MAX_DEPTH) return escapeMarkdown(collapse(collectText(el)));
    const next: Ctx = { depth: ctx.depth + 1 };
    const kids = (): string => {
      let s = '';
      for (const c of Array.from(el.childNodes)) s += node(c, next);
      return s;
    };
    switch (tag) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
        const text = collapse(kids()).trim();
        return text.length === 0 ? '' : `\n\n${'#'.repeat(Number(tag[1]))} ${text}\n\n`;
      }
      case 'p': { const text = kids().trim(); return text.length === 0 ? '' : `\n\n${text}\n\n`; }
      case 'br': return '  \n';
      case 'hr': return '\n\n---\n\n';
      case 'em': case 'i': { const text = collapse(kids()).trim(); return text.length === 0 ? '' : `*${text}*`; }
      case 'strong': case 'b': { const text = collapse(kids()).trim(); return text.length === 0 ? '' : `**${text}**`; }
      case 'del': case 's': case 'strike': { const text = collapse(kids()).trim(); return text.length === 0 ? '' : `~~${text}~~`; }
      case 'code': {
        const text = collapse(collectText(el)).trim();
        if (text.length === 0) return '';
        const fence = '`'.repeat(longestRun(text, '`') + 1);
        return `${fence}${text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text}${fence}`;
      }
      case 'pre': {
        const code = collectText(el).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
        const fence = '`'.repeat(Math.max(3, longestRun(code, '`') + 1));
        return `\n\n${fence}\n${code}\n${fence}\n\n`;
      }
      case 'a': {
        const href = safeUrl(el.getAttribute('href') ?? '', LINK_SCHEMES, base);
        const text = inline(el, next);
        return href.length > 0 ? `[${text.length > 0 ? text : escapeMarkdown(href)}](${href})` : text;
      }
      case 'img': {
        const cid = cidOf(el.getAttribute('src') ?? '');
        if (cid !== null) {
          const target = options.cidImages?.get(cid);
          if (target === undefined || isTrackingPixel(el)) return '';
          const alt = el.getAttribute('alt');
          const label = alt !== null && collapse(alt).trim().length > 0 ? collapse(alt).trim().slice(0, IMAGE_NAME_MAX) : target.name.slice(0, IMAGE_NAME_MAX);
          return `[image: ${escapeMarkdown(label)}](${target.href})`;
        }
        const src = safeUrl(el.getAttribute('src') ?? '', IMAGE_SCHEMES, base);
        if (src.length === 0 || isTrackingPixel(el)) return '';
        return `[image: ${escapeMarkdown(imageName(el.getAttribute('alt'), src))}](${src})`;
      }
      case 'blockquote': {
        const text = kids().trim();
        return text.length === 0 ? '' : `\n\n${text.split('\n').map((line) => `> ${line}`.trimEnd()).join('\n')}\n\n`;
      }
      case 'ul': case 'ol': {
        let index = 0;
        let out = '\n\n';
        for (const child of Array.from(el.childNodes)) {
          if (child.nodeType !== 1 || child.nodeName.toLowerCase() !== 'li') continue;
          const li = child as Element;
          const marker = tag === 'ul' ? '-' : `${++index}.`;
          let body = '';
          for (const c of Array.from(li.childNodes)) body += node(c, next);
          const text = body.trim().replace(/\n{2,}/g, '\n').split('\n').map((line, i) => (i === 0 ? line : `   ${line}`)).join('\n');
          if (text.length > 0) out += `${marker} ${text}\n`;
        }
        return `${out}\n`;
      }
      case 'table': {
        const rows = Array.from(el.querySelectorAll('tr')).map((tr) => Array.from(tr.children).map((cell) => inline(cell, next).replace(/(^|[^\\])\|/g, '$1\\|')));
        if (rows.length === 0) return '';
        const width = Math.max(...rows.map((row) => row.length));
        if (width === 0) return '';
        const line = (row: string[]): string => `| ${Array.from({ length: width }, (_, i) => row[i] ?? '').join(' | ')} |`;
        return `\n\n${line(rows[0]!)}\n| ${Array<string>(width).fill('---').join(' | ')} |\n${rows.slice(1).map(line).join('\n')}${rows.length > 1 ? '\n' : ''}\n`;
      }
      default: {
        const text = kids();
        return BLOCK.has(tag) && text.trim().length > 0 ? `\n\n${text.trim()}\n\n` : text;
      }
    }
  }

  return `${node(root, { depth: 0 }).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}
