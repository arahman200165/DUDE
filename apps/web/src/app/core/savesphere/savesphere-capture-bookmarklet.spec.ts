import { describe, expect, it } from 'vitest';
import { BOOKMARKLET_LIMITS, bookmarkletHref, bookmarkletOrigin, bookmarkletSource } from './savesphere-capture-bookmarklet';
import { parseCapturePrefill } from './savesphere-capture';

const ORIGIN = 'https://hub.example.test';

/** Runs the generated snippet against a fake page and returns the window it opened. */
function run(page: { href: string; title: string; selection: string; pathname?: string; origin?: string }, origin = ORIGIN) {
  const source = bookmarkletSource(origin);
  if (source === null) throw new Error('no source');
  const opened: { url: string; name: string; features: string }[] = [];
  const fakeWindow = {
    location: { href: page.href, origin: page.origin ?? 'https://page.test', pathname: page.pathname ?? '/path' },
    getSelection: () => page.selection,
    open: (url: string, name: string, features: string) => { opened.push({ url, name, features }); return null; },
  };
  new Function('window', 'document', `with(window){${source}}`)(fakeWindow, { title: page.title });
  return opened;
}

describe('the bookmarklet generator', () => {
  it('builds a javascript: URL for the Hub origin with no secret and no %', () => {
    const href = bookmarkletHref(ORIGIN);
    expect(href).toMatch(/^javascript:\(function\(\)\{/);
    expect(href).toContain(`'${ORIGIN}/savesphere/capture?popup=1&url='`);
    expect(href).not.toContain('%');
    expect(href).not.toMatch(/token|secret|bearer|fetch\(|XMLHttpRequest|cors/i);
  });

  it('accepts a bare http(s) origin with a port or IPv6 host and nothing else', () => {
    expect(bookmarkletOrigin('https://hub.example.test')).toBe('https://hub.example.test');
    expect(bookmarkletOrigin('http://192.168.1.5:8443')).toBe('http://192.168.1.5:8443');
    expect(bookmarkletOrigin('http://[::1]:8080')).toBe('http://[::1]:8080');
    for (const bad of ['', 'ftp://x.test', 'javascript:alert(1)', 'https://x.test/', "https://x.test'+alert(1)+'", 'https://x.test/path', 'https://user@x.test', 'https://x.test?x=1', 'https://x.test"', 'file:///c:/x']) {
      expect(bookmarkletOrigin(bad)).toBeNull();
      expect(bookmarkletHref(bad)).toBeNull();
    }
  });

  it('opens the Hub capture page in a noopener popup with the address, title and selection encoded', () => {
    const [opened] = run({ href: 'https://page.test/a?x=1&y=2#frag', title: 'A "quoted" <title> & more', selection: "it's a \"selection\" with 100% & stuff\nand a line" });
    expect(opened!.url.startsWith(`${ORIGIN}/savesphere/capture?popup=1&url=`)).toBe(true);
    expect(opened!.name).toBe('savesphere-capture');
    expect(opened!.features).toContain('noopener');
    expect(opened!.features).toContain('popup');
    const prefill = parseCapturePrefill(new URL(opened!.url).searchParams);
    expect(prefill.url).toBe('https://page.test/a?x=1&y=2#frag');
    expect(prefill.title).toBe('A "quoted" <title> & more');
    expect(prefill.text).toBe("it's a \"selection\" with 100% & stuff\nand a line");
    expect(prefill.popup).toBe(true);
  });

  it('survives quotes, backslashes and script text in the page data (it is only ever encoded)', () => {
    const hostile = "'\"\\`${alert(1)}</script><img src=x onerror=alert(1)>";
    const [opened] = run({ href: 'https://page.test/', title: hostile, selection: hostile });
    const params = new URL(opened!.url).searchParams;
    expect(params.get('title')).toBe(hostile);
    expect(params.get('text')).toBe(hostile);
    expect(opened!.url.startsWith(ORIGIN)).toBe(true);
  });

  it('caps the selection so the whole address stays short, even for three-byte characters', () => {
    const [opened] = run({ href: 'https://page.test/', title: 't', selection: '€'.repeat(50_000) });
    const text = new URL(opened!.url).searchParams.get('text') ?? '';
    expect(text.length).toBeGreaterThan(0);
    expect(encodeURIComponent(text).length).toBeLessThanOrEqual(BOOKMARKLET_LIMITS.encodedText);
    expect(opened!.url.length).toBeLessThan(8000);
  });

  it('cuts a long title and replaces a very long address with its origin and path', () => {
    const [opened] = run({ href: `https://page.test/p?${'q=1&'.repeat(1000)}`, title: 'T'.repeat(1000), selection: '', origin: 'https://page.test', pathname: '/p' });
    const params = new URL(opened!.url).searchParams;
    expect(params.get('title')).toHaveLength(BOOKMARKLET_LIMITS.title);
    expect(params.get('url')).toBe('https://page.test/p');
    expect(params.get('text')).toBe('');
  });

  it('does not break a surrogate pair when it cuts, and still opens the page for a lone surrogate', () => {
    const [cut] = run({ href: 'https://page.test/', title: '😀'.repeat(300), selection: '' });
    expect(new URL(cut!.url).searchParams.get('title')).toHaveLength(BOOKMARKLET_LIMITS.title);
    const [lone] = run({ href: 'https://page.test/', title: 't', selection: 'bad \uD83D end' });
    expect(lone!.url.startsWith(ORIGIN)).toBe(true);
  });

  it('still opens the page when there is no selection API', () => {
    const source = bookmarkletSource(ORIGIN)!;
    const opened: string[] = [];
    const fakeWindow = { location: { href: 'https://page.test/', origin: 'https://page.test', pathname: '/' }, getSelection: () => { throw new Error('no'); }, open: (url: string) => { opened.push(url); } };
    new Function('window', 'document', `with(window){${source}}`)(fakeWindow, { title: '' });
    expect(opened).toHaveLength(1);
  });
});
