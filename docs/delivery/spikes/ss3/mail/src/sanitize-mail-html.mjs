// Mail HTML sanitizer prototype: DOMPurify over a jsdom window (Hub-side).
// Contract: output never loads anything remote, never executes, never submits; remote images become inert placeholders,
// cid: images map to attachment refs, tracking pixels are removed. Inline `style` is dropped entirely (rich-text editor
// schema does not keep it, and it is the main exfil/obfuscation surface: url(), expression(), position:fixed overlays).
import { JSDOM } from 'jsdom';
import createDOMPurify from 'dompurify';

const window = new JSDOM('<!doctype html><html><body></body></html>').window;
const DOMPurify = createDOMPurify(window);
if (!DOMPurify.isSupported) throw new Error('DOMPurify unsupported in this DOM: it would fail OPEN (return input unchanged)');

const SAFE_LINK = /^(https?:|mailto:|tel:)/i;
const SAFE_DATA_IMG = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const MAX_DATA_IMG = 256 * 1024;

export function sanitizeMailHtml(html, { cidToAttachment = {} } = {}) {
  const report = { removedTrackingPixels: 0, remoteImages: [], cidRefs: [], strippedLinks: 0, dataImages: 0 };
  const hooks = {
    // runs on each element after DOMPurify's own allow-list pass
    afterSanitizeAttributes(node) {
      const tag = node.nodeName.toLowerCase();
      node.removeAttribute('style'); node.removeAttribute('class'); node.removeAttribute('id'); node.removeAttribute('name');
      if (tag === 'a') {
        const href = node.getAttribute('href');
        if (href !== null && !SAFE_LINK.test(href.trim())) { node.removeAttribute('href'); report.strippedLinks++; }
        if (node.hasAttribute('href')) { node.setAttribute('rel', 'noopener noreferrer nofollow'); node.setAttribute('target', '_blank'); }
        else { node.removeAttribute('target'); }
      }
      if (tag === 'img') {
        const src = (node.getAttribute('src') ?? '').trim();
        const w = parseInt(node.getAttribute('width') ?? '', 10), h = parseInt(node.getAttribute('height') ?? '', 10);
        node.removeAttribute('srcset'); node.removeAttribute('background'); node.removeAttribute('lowsrc'); node.removeAttribute('dynsrc');
        node.removeAttribute('width'); node.removeAttribute('height');
        if ((Number.isFinite(w) && w <= 1) || (Number.isFinite(h) && h <= 1)) { report.removedTrackingPixels++; node.remove(); return; }
        if (/^cid:/i.test(src)) {
          const cid = src.slice(4).replace(/^<|>$/g, '');
          report.cidRefs.push(cid);
          node.removeAttribute('src'); node.setAttribute('data-attachment-ref', cidToAttachment[cid] ?? `cid:${cid}`);
        } else if (/^https?:\/\//i.test(src) || src.startsWith('//')) {
          report.remoteImages.push(src);
          node.removeAttribute('src'); node.setAttribute('data-remote-src', src);
          if (!node.getAttribute('alt')) node.setAttribute('alt', '[remote image blocked]');
          node.setAttribute('data-blocked', 'remote-image');
        } else if (SAFE_DATA_IMG.test(src) && src.length <= MAX_DATA_IMG) { report.dataImages++; }
        else { node.removeAttribute('src'); node.setAttribute('data-blocked', 'unsupported-src'); }
      }
    },
  };
  DOMPurify.addHook('afterSanitizeAttributes', hooks.afterSanitizeAttributes);
  try {
    const clean = DOMPurify.sanitize(String(html), {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['style', 'form', 'iframe', 'frame', 'frameset', 'object', 'embed', 'meta', 'link', 'base', 'script', 'svg', 'math', 'audio', 'video', 'source', 'track', 'input', 'button', 'select', 'textarea', 'template', 'noscript', 'applet'],
      FORBID_ATTR: ['style', 'srcset', 'background', 'formaction', 'action', 'ping'],
      ALLOW_DATA_ATTR: false,
      KEEP_CONTENT: true,
      WHOLE_DOCUMENT: false,
    });
    return { html: clean, ...report };
  } finally { DOMPurify.removeHook('afterSanitizeAttributes'); }
}
