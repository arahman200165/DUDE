// node --test xss.test.mjs : proof that the Readability -> DOMPurify (strict allowlist) -> Markdown pipeline neutralises hostile content (jsdom engine).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extract, loadEngine, PURIFY_CONFIG, toMarkdown } from './pipeline.mjs';

const lib = await loadEngine('jsdom');
assert.equal(lib.purify.isSupported, true);
const clean = (dirty) => lib.purify.sanitize(dirty, PURIFY_CONFIG);

const VECTORS = [
  ['script tag', '<p>a</p><script>alert(1)</script>'], ['inline handler', '<p onclick="alert(1)">a</p>'], ['img onerror', '<img src=x onerror=alert(1)>'],
  ['javascript: href', '<a href="javascript:alert(1)">x</a>'], ['entity-encoded javascript:', '<a href="&#106;avascript:alert(1)">x</a>'], ['whitespace javascript:', '<a href="  javascript:alert(1)">x</a>'], ['tab-split javascript:', '<a href="jav&#x09;ascript:alert(1)">x</a>'],
  ['data: html image', '<img src="data:text/html,<script>alert(1)</script>">'], ['data: svg image', '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+">'], ['vbscript', '<a href="vbscript:msgbox(1)">x</a>'],
  ['iframe', '<iframe src="https://evil.example"></iframe>'], ['iframe srcdoc', '<iframe srcdoc="<script>alert(1)</script>"></iframe>'], ['object/embed', '<object data="x"></object><embed src="x">'],
  ['form + input', '<form action="https://evil" method=post><input name=pw type=password><button>go</button></form>'], ['style tag', '<style>body{background:url(https://evil/x)}</style><p>t</p>'], ['style attr', '<p style="background:url(javascript:alert(1))">t</p>'],
  ['svg onload', '<svg onload=alert(1)><circle r=1 /></svg>'], ['svg script', '<svg><script>alert(1)</script></svg>'], ['math/mglyph mXSS', '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;/mglyph&gt;&lt;img src=1 onerror=alert(1)&gt;">'],
  ['noscript mXSS', '<noscript><p title="</noscript><img src=x onerror=alert(1)>">'], ['template', '<template><img src=x onerror=alert(1)></template>'], ['base href', '<base href="https://evil/"><a href="x">a</a>'], ['meta refresh', '<meta http-equiv="refresh" content="0;url=https://evil">'],
  ['link rel', '<link rel=stylesheet href="https://evil/x.css">'], ['srcset', '<img srcset="https://evil/x 1x" src="https://ok.example/a.png">'], ['dom clobbering id/name', '<form id="x"><input name="attributes"></form><a id="cookie" name="cookie">x</a>'],
  ['data attributes', '<p data-evil="1" aria-label="x" class="a b" id="i">t</p>'], ['nested comment trick', '<p><!--><img src=x onerror=alert(1)>--></p>'], ['uppercase tags', '<SCRIPT>alert(1)</SCRIPT><IMG SRC=x ONERROR=alert(1)>'], ['null byte', '<scr\u0000ipt>alert(1)</scr\u0000ipt>'],
];
const FORBIDDEN = /<\s*(script|style|iframe|form|input|button|object|embed|svg|math|template|noscript|base|meta|link)\b|\son[a-z]+\s*=|javascript\s*:|vbscript\s*:|data\s*:|\sstyle\s*=|\ssrcset\s*=|\sclass\s*=|\sid\s*=|\sdata-|\saria-/i;

for (const [name, dirty] of VECTORS) {
  test(`sanitised: ${name}`, () => {
    const out = clean(dirty);
    assert.ok(!FORBIDDEN.test(out), `unsafe output: ${out}`);
  });
}
test('allowlist keeps the formatting we want', () => {
  const out = clean('<h2>T</h2><p>a <strong>b</strong> <em>c</em> <a href="https://ok.example/x" title="t">l</a> <img src="https://ok.example/i.png" alt="i"></p><ul><li>1</li></ul><pre><code>x</code></pre><blockquote>q</blockquote><table><tr><td>c</td></tr></table>');
  for (const frag of ['<h2>T</h2>', '<strong>b</strong>', '<em>c</em>', 'href="https://ok.example/x"', 'src="https://ok.example/i.png"', '<li>1</li>', '<pre><code>x</code></pre>', '<blockquote>q</blockquote>', '<td>c</td>']) assert.ok(out.includes(frag), frag + ' in ' + out);
});
test('mailto kept, ftp/relative/protocol-relative links dropped of href', () => {
  assert.ok(clean('<a href="mailto:a@b.example">m</a>').includes('mailto:'));
  for (const h of ['ftp://x.example/f', 'file:///etc/passwd', '//evil.example/x', 'intent://x#Intent;scheme=http;end']) assert.ok(!/href=/.test(clean(`<a href="${h}">x</a>`)), h);
});
test('script/style CONTENT is dropped, not leaked as text', () => {
  const out = clean('<p>keep</p><script>SECRETSCRIPT()</script><style>.SECRETSTYLE{}</style>');
  assert.ok(out.includes('keep') && !out.includes('SECRETSCRIPT') && !out.includes('SECRETSTYLE'), out);
});
test('end to end on the article fixture (has inline handler, js: link, onerror image): sanitised HTML and Markdown are clean', async () => {
  const html = readFileSync('fixtures/article.html', 'utf8');
  const r = await extract('jsdom', html, 'https://example.com/articles/x', { markdown: 'hand' });
  assert.ok(!FORBIDDEN.test(r.sanitizedHtml), 'html');
  assert.ok(!/alert\(|javascript:|onerror|onclick/i.test(r.markdown), 'markdown contains active content');
  assert.ok(r.markdown.includes('## '), 'headings survive');
  assert.ok(/\[[^\]]+\]\(https?:\/\//.test(r.markdown), 'absolute links survive');
});
test('markdown output of hostile text cannot smuggle raw HTML or script URLs', () => {
  const frag = lib.purify.sanitize('<p>x <a href="javascript:alert(1)">click</a> &lt;script&gt;alert(1)&lt;/script&gt; <b>[a](javascript:alert(1))</b></p>', { ...PURIFY_CONFIG, RETURN_DOM: true });
  const md = toMarkdown(frag);
  assert.ok(!/(^|[^\\])\]\(javascript:/i.test(md), md); // an unescaped ](javascript: would be a live link
  assert.ok(!/(^|[^\\])<script/i.test(md), md); // every < is escaped
  console.log('# markdown for hostile text:', JSON.stringify(md));
});

// ---- linkedom "direct" path: no DOMPurify (it cannot run on linkedom); the Markdown converter is the allowlist ----------------------------------------------
const filler = '<p>' + 'This is a long enough opening paragraph for the article extractor to choose it as content, with commas, and clauses, and more words. '.repeat(6) + '</p>';
for (const [name, dirty] of VECTORS) {
  test(`linkedom direct path: ${name}`, async () => {
    const r = await extract('linkedom', `<!doctype html><html><head><title>t</title></head><body><article>${filler}${dirty}${filler}</article></body></html>`, 'https://example.com/a', {});
    assert.ok(r.markdown !== undefined && r.markdown !== null, 'article extracted');
    const md = r.markdown;
    assert.ok(!/(^|[^\\])[<]/.test(md), `unescaped < in: ${md.slice(0, 200)}`);
    assert.ok(!/(^|[^\\])\]\((?!https?:|mailto:)/i.test(md), `non-http link/image target in: ${md.slice(0, 200)}`);
    // The NUL-split tag name is an unknown element to linkedom, so its text node survives as inert text ("alert(1)" with no markup): allowed, recorded in RESULTS.md.
    if (name !== 'null byte') assert.ok(!/alert\(1\)|onerror|onload|onclick/i.test(md), `active payload text leaked: ${md.slice(0, 200)}`);
  });
}
test('linkedom direct path keeps formatting, absolute links, drops relative and js links', async () => {
  const r = await extract('linkedom', `<!doctype html><html><body><article>${filler}<h2>Head</h2><p>a <strong>b</strong> <a href="https://ok.example/x">l</a> <a href="/rel">r</a> <a href="javascript:alert(1)">j</a></p><ul><li>one</li><li>two</li></ul>${filler}</article></body></html>`, 'https://example.com/a', {});
  assert.ok(r.markdown.includes('## Head') && r.markdown.includes('**b**') && r.markdown.includes('[l](https://ok.example/x)') && r.markdown.includes('- one'), r.markdown);
  assert.ok(!r.markdown.includes('(/rel)') && !r.markdown.includes('javascript'), r.markdown);
});
test('DOMPurify on a linkedom window is NOT supported and fails OPEN (documented finding)', async () => {
  const { parseHTML } = await import('linkedom');
  const createDOMPurify = (await import('dompurify')).default;
  const p = createDOMPurify(parseHTML('<!doctype html><html><body></body></html>').window);
  assert.ok(!p.isSupported);
  assert.equal(p.sanitize('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>', 'sanitize() returned the dirty input unchanged');
});
