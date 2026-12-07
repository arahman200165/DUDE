import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { HUB_VECTORS, INERT_TEXT_ALLOWED, MAIL_VECTORS } from './hostile-vectors.js';
import { escapeMarkdown, htmlToMarkdown, safeUrl } from './html-to-markdown.js';

const BACKSLASH = String.fromCharCode(92);
const bodyOf = (html: string) => parseHTML(`<!doctype html><html><head><title>t</title></head><body>${html}</body></html>`).document.body as unknown as Node;
const md = (html: string, baseUrl = 'https://example.com/articles/post'): string => htmlToMarkdown(bodyOf(html), { baseUrl });

/** The Markdown with its fenced code blocks removed (a `<` inside a fence is literal text, not markup). */
function withoutFences(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = /^(`{3,})\s*$/.exec(line)?.[1];
    if (fence === null && marker !== undefined) { fence = marker; continue; }
    if (fence !== null && marker === fence) { fence = null; continue; }
    if (fence === null) out.push(line);
  }
  return out.join('\n');
}
function hasUnescapedLt(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) if (text[i] === '<' && text[i - 1] !== BACKSLASH) return true;
  return false;
}
/** Every `](target)` of the output. */
const targets = (text: string): string[] => [...text.matchAll(/(?<!\\)\]\(([^)]*)\)/g)].map((m) => m[1]!);

const ALL = [...HUB_VECTORS, ...MAIL_VECTORS];

describe('the hostile vectors (the spikes\' 30 + 26 fixtures)', () => {
  it('has the 30 vectors of the Hub spike', () => {
    expect(HUB_VECTORS).toHaveLength(30);
    expect(new Set(ALL.map(([name]) => name)).size).toBe(ALL.length);
  });

  for (const [name, dirty] of ALL) {
    it(`is inert: ${name}`, () => {
      const out = md(`<p>before</p>${dirty}`);
      expect(out).toContain('before');
      const text = withoutFences(out);
      expect(hasUnescapedLt(text), `unescaped < in: ${out}`).toBe(false);
      for (const target of targets(out)) expect(/^(https?:|mailto:)/i.test(target), `non-http target ${target} in: ${out}`).toBe(true);
      expect(/data:|javascript:|vbscript:/i.test(out.replace(/\[image: [^\]]*\]/g, '')), `scheme text in: ${out}`).toBe(false);
      expect(/\bon[a-z]+\s*=/i.test(out), `handler in: ${out}`).toBe(false);
      if (!INERT_TEXT_ALLOWED.has(name) && !name.startsWith('mail:')) expect(/alert\(1\)|onerror|onload|onclick/i.test(out), `payload text in: ${out}`).toBe(false);
    });
  }

  it('drops script and style CONTENT instead of leaking it as text', () => {
    const out = md('<p>keep</p><script>SECRETSCRIPT()</script><style>.SECRETSTYLE{}</style><noscript>SECRETNOSCRIPT</noscript><template>SECRETTEMPLATE</template>');
    expect(out).toContain('keep');
    for (const word of ['SECRETSCRIPT', 'SECRETSTYLE', 'SECRETNOSCRIPT', 'SECRETTEMPLATE']) expect(out).not.toContain(word);
  });

  it('turns a data:image/svg+xml image (which DOMPurify itself lets through) into nothing', () => {
    expect(md('<p>x</p><img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+" alt="svg">')).not.toMatch(/image|svg|data:/i);
  });

  it('cannot smuggle a live link or raw HTML through hostile TEXT', () => {
    const out = md('<p>x <a href="javascript:alert(1)">click</a> &lt;script&gt;alert(1)&lt;/script&gt; <b>[a](javascript:alert(1))</b></p>');
    expect(targets(out)).toEqual([]);
    expect(hasUnescapedLt(out)).toBe(false);
    // the typed "[a](javascript:..." is escaped text, so it is not a link in any renderer
    expect(out).toContain(`${BACKSLASH}[a${BACKSLASH}](javascript:alert(1))`);
  });
});

describe('links and images', () => {
  it('keeps absolute http(s) and mailto links, resolves relative ones against the page and drops every other scheme', () => {
    const out = md('<p><a href="https://ok.example/x">l</a> <a href="/rel/a?b=1">r</a> <a href="../up">u</a> <a href="mailto:a@b.example">m</a> <a href="ftp://x.example/f">f</a> <a href="javascript:alert(1)">j</a> <a href="data:text/html,x">d</a></p>');
    expect(out).toContain('[l](https://ok.example/x)');
    expect(out).toContain('[r](https://example.com/rel/a?b=1)');
    expect(out).toContain('[u](https://example.com/up)');
    expect(out).toContain('[m](mailto:a@b.example)');
    expect(out).not.toMatch(/ftp:|javascript|data:/);
    expect(out).toMatch(/ f /); // the text of a dropped link stays
  });

  it('refuses credentials in a link, control characters and whitespace inside a scheme, and over-long targets', () => {
    expect(safeUrl('https://user:pw@example.com/x', ['https:'], undefined)).toBe('');
    expect(safeUrl(`jav${String.fromCharCode(9)}ascript:alert(1)`, ['https:', 'http:'], 'https://example.com/')).toBe('');
    expect(safeUrl(' https://example.com/a b ', ['https:'], undefined)).toBe('https://example.com/ab'); // whitespace is stripped, as browsers do inside a scheme
    expect(safeUrl(`https://example.com/${'a'.repeat(3000)}`, ['https:'], undefined)).toBe('');
    expect(safeUrl('/relative', ['https:'], undefined)).toBe(''); // no base: only absolute URLs
  });

  it('percent-encodes the characters that would end a Markdown link target', () => {
    const out = md('<p><a href="https://example.com/a(b)c&quot;d">t</a></p>');
    expect(out).toContain('[t](https://example.com/a%28b%29c%22d)');
  });

  it('turns an image into a [image: name] link to its original http(s) URL (PD-182), never an image, and never keeps a data or relative-less source', () => {
    const out = md('<p><img src="https://cdn.example/pics/cat.png" alt="A cat"> <img src="/img/dog.jpg"> <img src="https://cdn.example/x/y.png?w=1"> <img src="data:image/png;base64,AAAA" alt="inline"> <img src="javascript:alert(1)"></p>');
    expect(out).toContain('[image: A cat](https://cdn.example/pics/cat.png)');
    expect(out).toContain('[image: dog.jpg](https://example.com/img/dog.jpg)');
    expect(out).toContain('[image: y.png](https://cdn.example/x/y.png?w=1)');
    expect(out).not.toContain('![');
    expect(out).not.toMatch(/inline|data:|javascript/);
  });

  it('drops tracking pixels', () => {
    expect(md('<p>t<img src="https://t.example/p.gif" width="1" height="1"><img src="https://t.example/q.gif" width=0><img src="https://t.example/r.gif" height="1px"></p>')).not.toContain('image');
  });

  it('escapes an alt text so it cannot close the link', () => {
    expect(md('<p><img src="https://cdn.example/a.png" alt="x](javascript:alert(1)) ["></p>')).toBe(`[image: x${BACKSLASH}](javascript:alert(1)) ${BACKSLASH}[](https://cdn.example/a.png)\n`);
  });
});

describe('structure', () => {
  it('converts the allowlisted elements to Markdown', () => {
    const out = md('<h2>Head</h2><p>a <strong>b</strong> <em>c</em> <del>d</del> <code>e</code></p><ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul><ol><li>x</li><li>y</li></ol><blockquote><p>quoted</p></blockquote><hr><pre><code>let a = 1;\nlet b = 2;</code></pre>');
    expect(out).toContain('## Head');
    expect(out).toContain('a **b** *c* ~~d~~ `e`');
    expect(out).toContain('- one');
    expect(out).toContain('   - nested');
    expect(out).toContain('1. x\n2. y');
    expect(out).toContain('> quoted');
    expect(out).toContain('---');
    expect(out).toContain('```\nlet a = 1;\nlet b = 2;\n```');
  });

  it('keeps adjacent block elements apart (div, section, article, dd)', () => {
    const out = md('<div>first</div><div>second</div><section>third</section>');
    expect(out.split('\n\n').map((s) => s.trim()).filter(Boolean)).toEqual(['first', 'second', 'third']);
  });

  it('renders a table, escaping pipes', () => {
    const out = md('<table><tr><th>A</th><th>B</th></tr><tr><td>1|2</td><td><p>two</p></td></tr></table>');
    expect(out).toContain('| A | B |');
    expect(out).toContain('| --- | --- |');
    expect(out).toContain(`| 1${BACKSLASH}|2 | two |`);
  });

  it('fences code with more backticks than the code contains, so code cannot end its own fence', () => {
    const out = md('<pre>```\n&lt;b&gt;x&lt;/b&gt;\n```</pre>');
    expect(out).toContain('````\n```\n<b>x</b>\n```\n````');
    expect(md('<p><code>a`b</code></p>')).toContain('``a`b``');
  });

  it('escapes Markdown punctuation, angle brackets and ampersands in text', () => {
    expect(escapeMarkdown('a*b_c`d[e]f<g>h&i|j~k')).toBe(`a${BACKSLASH}*b${BACKSLASH}_c${BACKSLASH}\`d${BACKSLASH}[e${BACKSLASH}]f${BACKSLASH}<g${BACKSLASH}>h${BACKSLASH}&i${BACKSLASH}|j${BACKSLASH}~k`);
    expect(md('<p>1 &lt; 2 &amp; 3</p>')).toBe(`1 ${BACKSLASH}< 2 ${BACKSLASH}& 3\n`);
  });

  it('stops at 150 nested levels and flattens the rest, without a stack overflow', () => {
    const deep = `${'<div>'.repeat(1000)}deep text${'</div>'.repeat(1000)}`;
    const out = md(`<p>top</p>${deep}`);
    expect(out).toContain('top');
    expect(out).toContain('deep text');
  });

  it('produces nothing for an empty or all-skipped tree', () => {
    expect(md('<script>x</script><style>y</style>')).toBe('\n');
  });
});
