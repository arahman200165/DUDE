import { describe, expect, it } from 'vitest';
import { cleanText, decodeEntities, decodeHtml, isHtmlContentType, parseLinkMetadata, sniffImage } from './link-metadata.js';

const BASE = 'https://example.com/articles/one';

describe('parseLinkMetadata', () => {
  it('reads OpenGraph first, then Twitter, then the plain tags', () => {
    const html = `<!doctype html><html><head><title>Plain &amp; simple</title>
      <meta name="description" content="Plain description">
      <meta property="og:title" content="OG title"><meta property="og:description" content="OG description"><meta property="og:site_name" content="Example Site">
      <meta property="og:image" content="/img/og.png"><meta name="twitter:image" content="https://cdn.example.com/tw.jpg">
      <link rel="canonical" href="/articles/one?ref=x"><link rel="icon" href="/favicon-32.png" sizes="32x32"><link rel="apple-touch-icon" href="/apple.png" sizes="180x180">
      </head><body><h1>x</h1></body></html>`;
    expect(parseLinkMetadata(html, BASE)).toEqual({
      title: 'OG title', description: 'OG description', siteName: 'Example Site', canonicalUrl: 'https://example.com/articles/one?ref=x',
      iconCandidates: ['https://example.com/favicon-32.png', 'https://example.com/apple.png', 'https://example.com/favicon.ico'],
      imageCandidates: ['https://example.com/img/og.png', 'https://cdn.example.com/tw.jpg'],
    });
  });

  it('falls back to <title>, the description meta and og:url, and always ends the icon list with /favicon.ico', () => {
    const meta = parseLinkMetadata('<head><title>  Hello\n   world </title><meta name=description content=\'Just text\'><meta property=og:url content="https://example.com/canon"></head>', BASE);
    expect(meta).toMatchObject({ title: 'Hello world', description: 'Just text', siteName: null, canonicalUrl: 'https://example.com/canon', iconCandidates: ['https://example.com/favicon.ico'], imageCandidates: [] });
  });

  it('ranks icons: a 32 to 256 px icon, then bigger, then smaller, then Apple touch icons', () => {
    const html = `<head><link rel="apple-touch-icon" href="/a.png"><link rel="icon" href="/tiny.png" sizes="16x16"><link rel="icon" href="/huge.png" sizes="512x512"><link rel="shortcut icon" href="/good.png" sizes="48x48"></head>`;
    expect(parseLinkMetadata(html, BASE).iconCandidates.slice(0, 3)).toEqual(['https://example.com/good.png', 'https://example.com/huge.png', 'https://example.com/tiny.png']);
  });

  it('stops at </head> and at <body>: a body meta tag and a title there are ignored', () => {
    expect(parseLinkMetadata('<head><title>Real</title></head><body><title>Fake</title><meta property="og:title" content="Fake"></body>', BASE).title).toBe('Real');
    expect(parseLinkMetadata('<title>Real</title><body><meta property="og:title" content="Fake">', BASE).title).toBe('Real');
  });

  it('skips comments and script, style and template content, so markup inside them is not read', () => {
    const html = `<head><!-- <meta property="og:title" content="comment"> --><script>var s = '<meta property="og:title" content="script">';</script>
      <style>/* <title>style</title> */</style><template><title>tpl</title></template><title>Actual</title></head>`;
    expect(parseLinkMetadata(html, BASE).title).toBe('Actual');
  });

  it('is quote aware: a > inside an attribute value does not end the tag', () => {
    expect(parseLinkMetadata('<head><meta property="og:title" content="a > b"><meta name="description" content=\'it"s\'></head>', BASE)).toMatchObject({ title: 'a > b', description: 'it"s' });
  });

  it('refuses non-http(s) and credentialed URLs and drops the fragment', () => {
    const html = `<head><meta property="og:image" content="javascript:alert(1)"><meta property="og:image" content="data:image/png;base64,AAAA"><meta property="og:image" content="https://u:p@evil.test/x.png">
      <meta property="og:image" content="//cdn.example.com/p.png#frag"><link rel="icon" href="file:///etc/passwd"></head>`;
    const meta = parseLinkMetadata(html, BASE);
    expect(meta.imageCandidates).toEqual(['https://cdn.example.com/p.png']);
    expect(meta.iconCandidates).toEqual(['https://example.com/favicon.ico']);
  });

  it('strips control characters, collapses whitespace and clips long text', () => {
    const meta = parseLinkMetadata(`<head><title>a\u0000b‮\tc   d</title><meta name="description" content="${'x'.repeat(5000)}"></head>`, BASE);
    expect(meta.title).toBe('a b c d');
    expect(meta.description?.length).toBe(2000);
    expect(meta.description?.endsWith('…')).toBe(true);
  });

  it('survives malformed and hostile input without throwing or looping', () => {
    const inputs = ['', '<', '<head', '<head><meta', '<head><meta property="og:title', '<head><title>unterminated', '<<<<<>>>>>', '<head><script>never closed', '<head>' + '<meta ='.repeat(5000), '<head><a ="" ="" =>', 'İ'.repeat(50000) + '<title>x</title>'];
    for (const input of inputs) expect(() => parseLinkMetadata(input, BASE), input.slice(0, 20)).not.toThrow();
  });

  it('only scans the first 256 KiB', () => {
    expect(parseLinkMetadata(`${' '.repeat(300 * 1024)}<head><title>late</title>`, BASE).title).toBeNull();
  });

  it('caps the candidate lists', () => {
    const images = Array.from({ length: 20 }, (_, n) => `<meta property="og:image" content="/i${n}.png">`).join('');
    const icons = Array.from({ length: 20 }, (_, n) => `<link rel="icon" href="/f${n}.png">`).join('');
    const meta = parseLinkMetadata(`<head>${images}${icons}</head>`, BASE);
    expect(meta.imageCandidates).toHaveLength(3);
    expect(meta.iconCandidates).toHaveLength(4);
  });
});

describe('text helpers', () => {
  it('decodes the common named and numeric references and leaves unknown ones', () => {
    expect(decodeEntities('a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#x27; &mdash; &unknown; &#0; &#xD800;')).toBe('a & b <c> "d" \'e\' — &unknown;  ');
    expect(cleanText('  ', 10)).toBeNull();
    expect(cleanText(undefined, 10)).toBeNull();
  });

  it('decodes by the header charset, then a meta charset, then UTF-8', () => {
    const latin1 = Buffer.from('<head><title>café</title>', 'latin1');
    expect(decodeHtml(latin1, 'text/html; charset=ISO-8859-1')).toContain('café');
    expect(decodeHtml(Buffer.from('<head><meta charset="iso-8859-1"><title>café</title>', 'latin1'), 'text/html')).toContain('café');
    expect(decodeHtml(Buffer.from('<title>café</title>', 'utf8'), null)).toContain('café');
    expect(() => decodeHtml(Buffer.from('x'), 'text/html; charset=not-a-charset')).not.toThrow();
  });

  it('accepts HTML and XHTML content types (and an unnamed one) only', () => {
    expect(isHtmlContentType('text/html; charset=utf-8')).toBe(true);
    expect(isHtmlContentType('application/xhtml+xml')).toBe(true);
    expect(isHtmlContentType(null)).toBe(true);
    for (const type of ['application/pdf', 'image/png', 'application/json', 'text/plain']) expect(isHtmlContentType(type)).toBe(false);
  });
});

describe('sniffImage', () => {
  const head = (...bytes: number[]): Uint8Array => Uint8Array.from([...bytes, ...Array<number>(16).fill(0)]);
  it('recognises the raster formats by magic number', () => {
    expect(sniffImage(head(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('png');
    expect(sniffImage(head(0xff, 0xd8, 0xff, 0xe0))).toBe('jpeg');
    expect(sniffImage(head(0x47, 0x49, 0x46, 0x38, 0x39, 0x61))).toBe('gif');
    expect(sniffImage(Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ', 'latin1'))).toBe('webp');
    expect(sniffImage(head(0, 0, 1, 0, 2, 0))).toBe('ico');
    expect(sniffImage(Buffer.from('\u0000\u0000\u0000 ftypavif', 'latin1'))).toBe('avif');
  });
  it('refuses SVG, HTML, text and empty input', () => {
    for (const text of ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', '<html></html>', 'GIF', '']) expect(sniffImage(Buffer.from(text))).toBeNull();
  });
});
