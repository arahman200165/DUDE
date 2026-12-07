// EXPERIMENT ONLY (proof 2): make DOMPurify accept a linkedom window by patching the two things it probes for.
import { parseHTML } from 'linkedom';
import createDOMPurify from 'dompurify';
export function linkedomWindowForPurify() {
  const mk = () => parseHTML('<!doctype html><html><head></head><body></body></html>');
  const { window, document } = mk();
  Object.defineProperty(document, 'implementation', { value: { createHTMLDocument: () => { const d = mk(); patch(d.window, d.document); return d.document; } }, configurable: true });
  patch(window, document);
  function patch(w) { if (!w.NodeFilter) w.NodeFilter = { FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3, SHOW_ALL: 0xffffffff, SHOW_ELEMENT: 1, SHOW_TEXT: 4, SHOW_COMMENT: 128, SHOW_PROCESSING_INSTRUCTION: 64, SHOW_CDATA_SECTION: 8 }; }
  return window;
}
export const makePurify = () => createDOMPurify(linkedomWindowForPurify());
if (process.argv[1]?.endsWith('shim-linkedom-purify.mjs')) {
  const p = makePurify();
  console.log('isSupported', p.isSupported);
  const dirty = [
    '<p onclick="x">hi<script>alert(1)</script><a href="javascript:alert(1)">l</a><img src=x onerror=alert(1)></p>',
    '<iframe src="https://evil"></iframe><form action="/x"><input name=a></form><style>*{}</style><svg onload=alert(1)><circle/></svg>',
    '<a href="&#106;avascript:alert(1)">x</a><a href=" javascript:alert(1)">y</a><img src="data:text/html,<script>alert(1)</script>">',
    '<math><mi//xlink:href="data:x,<script>alert(1)</script>">', '<noscript><p title="</noscript><img src=x onerror=alert(1)>">', '<div><template><img src=x onerror=alert(1)></template></div>',
  ];
  try { for (const d of dirty) console.log(JSON.stringify(p.sanitize(d, { ALLOWED_TAGS: ['p','a','img'], ALLOWED_ATTR: ['href','src'], ALLOWED_URI_REGEXP: /^(?:https?:|mailto:)/i }))); } catch (e) { console.log('ERR', e.stack.split('\n').slice(0,6).join('\n')); }
}
