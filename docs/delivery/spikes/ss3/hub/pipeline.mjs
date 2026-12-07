// Proof 2 pipeline: HTML -> (server DOM) -> Readability -> DOMPurify (strict allowlist) -> Markdown. Engine = 'linkedom' | 'jsdom'.
import { performance } from 'node:perf_hooks';

export const PURIFY_CONFIG = {
  ALLOWED_TAGS: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'em', 'i', 'strong', 'b', 'del', 's', 'sup', 'sub', 'a', 'img', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'figure', 'figcaption'],
  ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'colspan', 'rowspan'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:)/i,
  FORBID_TAGS: ['script', 'style', 'iframe', 'form', 'input', 'button', 'textarea', 'select', 'object', 'embed', 'svg', 'math', 'link', 'meta', 'base', 'template', 'noscript'],
  FORBID_ATTR: ['style', 'class', 'id', 'srcset', 'onerror', 'onclick'],
  KEEP_CONTENT: true, // keep inner text of an unknown wrapper (div/span) but never the content of script/style (DOMPurify's FORBID_CONTENTS)
  SANITIZE_DOM: true,
  SAFE_FOR_TEMPLATES: false,
  WHOLE_DOCUMENT: false,
  RETURN_DOM: false,
};

export async function loadEngine(engine) {
  const t0 = performance.now();
  const { Readability } = await import('@mozilla/readability');
  const createDOMPurify = (await import('dompurify')).default;
  let parse, purifyWindow;
  if (engine === 'linkedom') {
    const { parseHTML } = await import('linkedom');
    parse = (html) => { const { document, window } = parseHTML(html); return { document, window }; };
  } else if (engine === 'jsdom') {
    const { JSDOM, VirtualConsole } = await import('jsdom');
    // no resources, no scripts: runScripts omitted (default = scripts never run), no network
    parse = (html, url) => { const dom = new JSDOM(html, { url, virtualConsole: new VirtualConsole() }); return { document: dom.window.document, window: dom.window }; };
    purifyWindow = () => new JSDOM('<!doctype html><html><body></body></html>').window;
  } else throw new Error('unknown engine ' + engine);
  // DOMPurify cannot run on a linkedom window (isSupported is falsy and sanitize() returns its input UNCHANGED, see RESULTS.md), so there is no purifier for linkedom.
  const purify = engine === 'linkedom' ? null : createDOMPurify(purifyWindow());
  if (purify !== null && purify.isSupported !== true) throw new Error('DOMPurify is not supported on this window');
  // DOMPurify exempts <img src="data:..."> from ALLOWED_URI_REGEXP (its DATA_URI_TAGS carve-out): drop every non-http(s) src ourselves.
  purify?.addHook('afterSanitizeAttributes', (node) => {
    if (node.hasAttribute && node.hasAttribute('src') && !/^https?:/i.test(node.getAttribute('src'))) node.removeAttribute('src');
  });
  const loadMs = performance.now() - t0;
  return { Readability, purify, parse, loadMs, purifyWindow };
}

// Tags whose content must never reach the output, even as text.
const SKIP = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed', 'svg', 'math', 'select', 'option', 'textarea', 'button', 'input', 'head', 'title', 'link', 'meta', 'form', 'canvas', 'audio', 'video', 'source', 'frame', 'frameset', 'applet', 'base']);
const CONTROL_AND_SPACE = /[\u0000- \u007f-\u009f]+/g;
const safeUrl = (u, schemes) => {
  const t = u.replace(CONTROL_AND_SPACE, ''); // browsers ignore tabs/newlines inside a scheme: "jav\tascript:"
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(t);
  return m !== null && schemes.includes(m[1].toLowerCase()) ? u.trim().replace(/[()\s<>]/g, (c) => encodeURIComponent(c)) : '';
};

/**
 * Hand-written DOM -> Markdown converter. It is itself an allowlist (it emits text and Markdown syntax for known tags only, never HTML),
 * so over an unsanitised DOM it is a sanitiser too (the "direct" path used with linkedom); over a DOMPurify result it is belt and braces.
 */
export function toMarkdown(root) {
  const esc = (s) => s.replace(/([\\`*_\[\]<&])/g, '\\$1'); // `<` and `&` escaped so text can never become raw HTML / an entity in a renderer
  const inline = (n) => {
    let s = '';
    for (const c of n.childNodes) s += node(c, { inline: true });
    return s;
  };
  function node(n, ctx = {}) {
    if (n.nodeType === 3) return ctx.pre ? n.nodeValue : esc(n.nodeValue.replace(/\s+/g, ' '));
    if (n.nodeType !== 1) return '';
    const tag = n.nodeName.toLowerCase();
    if (SKIP.has(tag)) return '';
    if ((ctx.depth ?? 0) > 150) return esc(n.textContent ?? ''); // depth guard: no stack overflow on hostile nesting
    ctx = { ...ctx, depth: (ctx.depth ?? 0) + 1 };
    const kids = () => { let s = ''; for (const c of n.childNodes) s += node(c, ctx); return s; };
    switch (tag) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return `\n\n${'#'.repeat(Number(tag[1]))} ${kids().trim()}\n\n`;
      case 'p': return `\n\n${kids().trim()}\n\n`;
      case 'br': return '  \n';
      case 'hr': return '\n\n---\n\n';
      case 'em': case 'i': return `*${kids().trim()}*`;
      case 'strong': case 'b': return `**${kids().trim()}**`;
      case 'del': case 's': return `~~${kids().trim()}~~`;
      case 'code': return ctx.pre ? kids() : `\`${n.textContent}\``;
      case 'pre': { const code = n.textContent.replace(/\n$/, '').replace(/```/g, '` ` `'); return `\n\n\`\`\`\n${code}\n\`\`\`\n\n`; }
      case 'a': { const href = safeUrl(n.getAttribute('href') ?? '', ['http', 'https', 'mailto']); const t = kids().trim(); return href ? `[${t || href}](${href})` : t; }
      case 'img': { const src = safeUrl(n.getAttribute('src') ?? '', ['http', 'https']); return src ? `![${esc(n.getAttribute('alt') ?? '')}](${src})` : ''; }
      case 'blockquote': return `\n\n${kids().trim().split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
      case 'ul': case 'ol': {
        let i = 0; let s = '\n\n';
        for (const li of n.children) {
          if (li.nodeName.toLowerCase() !== 'li') continue;
          const marker = tag === 'ul' ? '-' : `${++i}.`;
          const body = [...li.childNodes].map((c) => node(c, ctx)).join('').trim().replace(/\n{2,}/g, '\n').split('\n').map((l, k) => (k ? `   ${l}` : l)).join('\n');
          s += `${marker} ${body}\n`;
        }
        return s + '\n';
      }
      case 'table': {
        const rows = [...n.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => inline(c).trim().replace(/\|/g, '\\|')));
        if (rows.length === 0) return '';
        const w = Math.max(...rows.map((r) => r.length));
        const line = (r) => `| ${Array.from({ length: w }, (_, i) => r[i] ?? '').join(' | ')} |`;
        return `\n\n${line(rows[0])}\n| ${Array(w).fill('---').join(' | ')} |\n${rows.slice(1).map(line).join('\n')}\n\n`;
      }
      default: return kids();
    }
  }
  return node(root, {}).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

export async function extract(engine, html, url, { markdown = 'hand', maxElemsToParse = 0 } = {}) {
  const T = {};
  let t = performance.now();
  const lib = await loadEngine(engine);
  T.loadMs = lib.loadMs; t = performance.now();
  const { document } = lib.parse(html, url);
  T.parseMs = performance.now() - t; t = performance.now();
  const direct = lib.purify === null; // linkedom: no DOMPurify, Readability hands back the live element and toMarkdown (an allowlist) walks it
  const reader = new lib.Readability(document, { maxElemsToParse, keepClasses: false, disableJSONLD: false, ...(direct ? { serializer: (el) => el } : {}) });
  const article = reader.parse();
  T.readabilityMs = performance.now() - t; t = performance.now();
  if (!article) return { T, article: null };
  if (direct) {
    const md = toMarkdown(article.content);
    T.markdownMs = performance.now() - t;
    return { T, article: { title: article.title, byline: article.byline, length: article.length }, sanitizedHtml: null, markdown: md };
  }
  const clean = lib.purify.sanitize(article.content, { ...PURIFY_CONFIG, RETURN_DOM: true });
  T.sanitizeMs = performance.now() - t; t = performance.now();
  let md;
  if (markdown === 'turndown') {
    const TurndownService = (await import('turndown')).default;
    md = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' }).turndown(clean);
  } else md = toMarkdown(clean);
  T.markdownMs = performance.now() - t;
  return { T, article: { title: article.title, byline: article.byline, length: article.length, siteName: article.siteName }, sanitizedHtml: clean.innerHTML, markdown: md };
}
