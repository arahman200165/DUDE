import { describe, expect, it } from 'vitest';
import { HUB_VECTORS, INERT_TEXT_ALLOWED, MAIL_VECTORS } from './hostile-vectors.js';
import { MIN_ARTICLE_CHARS, extractReadable } from './readable-extract.js';

const BACKSLASH = String.fromCharCode(92);
const URL_OF_PAGE = 'https://example.com/articles/post';
const filler = `<p>${'This is a long enough opening paragraph for the article extractor to choose it as content, with commas, and clauses, and more words. '.repeat(6)}</p>`;
const page = (inner: string, head = '<title>A title</title>'): string => `<!doctype html><html lang="en"><head>${head}</head><body><article>${filler}${inner}${filler}</article></body></html>`;

function hasUnescapedLt(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) if (text[i] === '<' && text[i - 1] !== BACKSLASH) return true;
  return false;
}

describe('extractReadable (pre-scan, linkedom, Readability, the allowlist converter)', () => {
  it('extracts an article to Markdown with its title, byline, excerpt and language', async () => {
    const html = page(
      '<h2>Section</h2><p>Text with <strong>bold</strong>, <em>italic</em> and a <a href="/other">relative link</a> and <a href="https://ok.example/x">an absolute one</a>.</p><ul><li>one</li><li>two</li></ul><pre><code>x = 1</code></pre>',
      '<title>The Real Title</title><meta name="author" content="Jane Writer"><meta property="og:site_name" content="Example Daily">',
    );
    const result = await extractReadable(html, { url: URL_OF_PAGE });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { article } = result;
    expect(article.title).toBe('The Real Title');
    expect(article.byline).toBe('Jane Writer');
    expect(article.lang).toBe('en');
    expect(article.excerpt).toMatch(/^This is a long enough opening paragraph/);
    expect(article.markdown).toContain('## Section');
    expect(article.markdown).toContain('**bold**');
    expect(article.markdown).toContain('[an absolute one](https://ok.example/x)');
    expect(article.markdown).toContain('[relative link](https://example.com/other)');
    expect(article.markdown).toContain('- one');
    expect(article.markdown).toContain('```\nx = 1\n```');
  });

  it('turns images into [image: name] links and keeps no image element', async () => {
    const result = await extractReadable(page('<p><img src="https://cdn.example/pics/cat.png" alt="A cat"></p>'), { url: URL_OF_PAGE });
    expect(result.ok && result.article.markdown).toContain('[image: A cat](https://cdn.example/pics/cat.png)');
    expect(result.ok && result.article.markdown).not.toContain('![');
  });

  it('says no-article for a page with too little text (a login wall, a stub)', async () => {
    expect(await extractReadable('<!doctype html><html><body><p>Please sign in.</p></body></html>', { url: URL_OF_PAGE })).toEqual({ ok: false, reason: 'no-article' });
    expect(await extractReadable('', { url: URL_OF_PAGE })).toMatchObject({ ok: false });
    expect(MIN_ARTICLE_CHARS).toBe(120);
  });

  it('refuses a pathological page by the pre-scan before any DOM is built', async () => {
    expect(await extractReadable('<div>'.repeat(500), { url: URL_OF_PAGE })).toEqual({ ok: false, reason: 'too-complex', detail: 'too-deep' });
    expect(await extractReadable('<br>'.repeat(130_000), { url: URL_OF_PAGE })).toEqual({ ok: false, reason: 'too-complex', detail: 'too-many-tags' });
  });

  it('applies maxElemsToParse as the second line', async () => {
    const result = await extractReadable(page('<p>a</p>'.repeat(50)), { url: URL_OF_PAGE, maxElemsToParse: 10 });
    expect(result).toEqual({ ok: false, reason: 'too-complex', detail: 'elements' });
  });

  it('survives a 1 MiB attribute value and 150 attributes on one tag', async () => {
    const attrs = Array.from({ length: 150 }, (_, i) => `data-a${i}="1"`).join(' ');
    const result = await extractReadable(page(`<p ${attrs} title="${'x'.repeat(1_000_000)}">more text</p>`), { url: URL_OF_PAGE });
    expect(result.ok).toBe(true);
  });

  it('clips and cleans the metadata strings (no control or bidi characters)', async () => {
    const bidi = String.fromCharCode(0x202e);
    const result = await extractReadable(page('<p>x</p>', `<title>${'T'.repeat(500)}${bidi}evil</title>`), { url: URL_OF_PAGE });
    expect(result.ok && result.article.title!.length).toBeLessThanOrEqual(300);
    expect(result.ok && result.article.title).not.toContain(bidi);
  });

  describe('the hostile vectors, end to end', () => {
    for (const [name, dirty] of [...HUB_VECTORS, ...MAIL_VECTORS]) {
      it(`yields inert Markdown: ${name}`, async () => {
        const result = await extractReadable(page(dirty), { url: URL_OF_PAGE });
        expect(result.ok, 'the surrounding article is still extracted').toBe(true);
        if (!result.ok) return;
        const out = result.article.markdown;
        expect(hasUnescapedLt(out), `unescaped < in: ${out.slice(0, 300)}`).toBe(false);
        for (const m of out.matchAll(/(?<!\\)\]\(([^)]*)\)/g)) expect(/^(https?:|mailto:)/i.test(m[1]!), `target ${m[1]} in: ${out.slice(0, 300)}`).toBe(true);
        expect(/\bon[a-z]+\s*=/i.test(out), 'handler text').toBe(false);
        if (!INERT_TEXT_ALLOWED.has(name) && !name.startsWith('mail:')) expect(/alert\(1\)|onerror|onload|onclick/i.test(out), `payload text in: ${out.slice(0, 300)}`).toBe(false);
      });
    }
  });
});
