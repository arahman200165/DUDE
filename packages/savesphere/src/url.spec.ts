import { describe, expect, it } from 'vitest';
import { CAPTURE_URL_MAX_LENGTH } from './limits.js';
import { SHORT_LINK_HOSTS, TRACKING_PARAM_NAMES, TRACKING_PARAM_PREFIXES, hostOfUrl, isShortLinkHost, isTrackingParam, normalizeUrl, soleUrlOf } from './url.js';

describe('normalizeUrl', () => {
  it('lowercases the scheme and host, drops a default port and the fragment, and gives an empty path as /', () => {
    expect(normalizeUrl('HTTPS://Example.COM:443/Path/To?x=1#frag')).toBe('https://example.com/Path/To?x=1');
    expect(normalizeUrl('http://Example.com:80')).toBe('http://example.com/');
    expect(normalizeUrl('http://example.com:8080/a')).toBe('http://example.com:8080/a');
    expect(normalizeUrl('https://example.com:80/a')).toBe('https://example.com:80/a'); // 80 is not the default for https
    expect(normalizeUrl('https://example.com')).toBe('https://example.com/');
    expect(normalizeUrl('https://example.com/#top')).toBe('https://example.com/');
    expect(normalizeUrl('https://example.com/a#/spa/route')).toBe('https://example.com/a');
  });

  it('keeps path case, a trailing slash and a leading www (all significant)', () => {
    expect(normalizeUrl('https://www.example.com/Docs/')).toBe('https://www.example.com/Docs/');
    expect(normalizeUrl('https://example.com/docs')).not.toBe(normalizeUrl('https://example.com/docs/'));
    expect(normalizeUrl('https://www.example.com/')).not.toBe(normalizeUrl('https://example.com/'));
  });

  it('drops a trailing dot of the host and any credentials', () => {
    expect(normalizeUrl('https://example.com./a')).toBe('https://example.com/a');
    expect(normalizeUrl('https://user:secret@example.com/a')).toBe('https://example.com/a');
    expect(normalizeUrl('https://user@example.com/a')).toBe('https://example.com/a');
    expect(normalizeUrl('https://user:secret@example.com/a')).not.toContain('secret');
  });

  it('keeps an IPv6 literal bracketed and its non-default port', () => {
    expect(normalizeUrl('http://[2001:DB8::1]:8080/x')).toBe('http://[2001:db8::1]:8080/x');
    expect(normalizeUrl('http://[::1]/')).toBe('http://[::1]/');
  });

  it('lowercases and punycodes an international host the way the URL parser does', () => {
    expect(normalizeUrl('https://BÜCHER.example/x')).toBe('https://xn--bcher-kva.example/x');
  });

  it('drops every tracking parameter, whatever its case, and keeps the rest', () => {
    expect(normalizeUrl('https://example.com/p?utm_source=a&id=7&UTM_Medium=b&fbclid=zzz&gclid=1&igsh=q&igshid=r&si=s&mc_cid=1&mc_eid=2&ref_src=twsrc&page=2'))
      .toBe('https://example.com/p?id=7&page=2');
    expect(normalizeUrl('https://example.com/p?utm_source=a&fbclid=1')).toBe('https://example.com/p');
    expect(normalizeUrl('https://youtu.be/abc?si=TRACK&t=42')).toBe('https://youtu.be/abc?t=42');
  });

  it('never drops a parameter that can change what a page shows', () => {
    for (const name of ['ref', 'v', 'q', 'id', 'page', 'feature', 'source', 'utm', 'sid', 'sig']) {
      expect(normalizeUrl(`https://example.com/?${name}=1`)).toBe(`https://example.com/?${name}=1`);
    }
  });

  it('sorts the query by decoded name, stably, and keeps each pair\'s original bytes', () => {
    expect(normalizeUrl('https://example.com/?b=2&a=1&c=3')).toBe('https://example.com/?a=1&b=2&c=3');
    expect(normalizeUrl('https://example.com/?b=2&a=1')).toBe(normalizeUrl('https://example.com/?a=1&b=2'));
    // repeated names keep their relative order
    expect(normalizeUrl('https://example.com/?tag=z&a=0&tag=y&tag=x')).toBe('https://example.com/?a=0&tag=z&tag=y&tag=x');
    // encodings are not rewritten: a plus and %20 are different pairs
    expect(normalizeUrl('https://example.com/?q=1+2')).toBe('https://example.com/?q=1+2');
    expect(normalizeUrl('https://example.com/?q=1%202')).toBe('https://example.com/?q=1%202');
    // an encoded name sorts, and is matched, by its decoded form
    expect(normalizeUrl('https://example.com/?%75tm_source=x&k=1')).toBe('https://example.com/?k=1');
    expect(normalizeUrl('https://example.com/?%7a=1&a=2')).toBe('https://example.com/?a=2&%7a=1');
    // empty segments and a bare ? vanish; a flag without = survives
    expect(normalizeUrl('https://example.com/?')).toBe('https://example.com/');
    expect(normalizeUrl('https://example.com/?&&a=1&')).toBe('https://example.com/?a=1');
    expect(normalizeUrl('https://example.com/?flag&a=1')).toBe('https://example.com/?a=1&flag');
    expect(normalizeUrl('https://example.com/?=x&a=1')).toBe('https://example.com/?=x&a=1');
  });

  it('is idempotent: normalizing a normalized URL changes nothing', () => {
    const inputs = [
      'HTTPS://Example.COM:443/A/b?z=1&utm_source=x&a=2#f', 'http://[::1]:80/x?b&a', 'https://a.example/?q=%E2%9C%93&c=%zz', 'https://example.com./', 'http://user:p@host.example:81/p?x=1',
    ];
    for (const input of inputs) {
      const once = normalizeUrl(input);
      expect(once).not.toBeNull();
      expect(normalizeUrl(once!)).toBe(once);
    }
  });

  it('refuses anything that is not a plain http(s) URL', () => {
    for (const input of ['', '   ', 'not a url', 'example.com/path', '//example.com/x', 'ftp://example.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'mailto:a@b.c', 'blob:https://example.com/x', 'chrome://settings', 'https://']) {
      expect(normalizeUrl(input), input).toBeNull();
    }
    expect(normalizeUrl('https://example.com/' + 'a'.repeat(CAPTURE_URL_MAX_LENGTH))).toBeNull();
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeUrl('  https://example.com/a\n')).toBe('https://example.com/a');
  });

  it('keeps the tracking lists closed and lowercase, and every listed name is recognised', () => {
    for (const name of TRACKING_PARAM_NAMES) expect(name).toBe(name.toLowerCase());
    for (const prefix of TRACKING_PARAM_PREFIXES) expect(prefix).toBe(prefix.toLowerCase());
    for (const name of TRACKING_PARAM_NAMES) expect(isTrackingParam(name)).toBe(true);
    expect(isTrackingParam('UTM_Campaign')).toBe(true);
    expect(isTrackingParam('mc_anything')).toBe(true);
    expect(isTrackingParam('utm')).toBe(false);
    expect(isTrackingParam('')).toBe(false);
    for (const required of ['fbclid', 'gclid', 'igsh', 'igshid', 'si', 'ref_src']) expect(TRACKING_PARAM_NAMES).toContain(required);
    for (const required of ['utm_', 'mc_']) expect(TRACKING_PARAM_PREFIXES).toContain(required);
  });
});

describe('short-link hosts', () => {
  it('matches a listed host exactly, case-insensitively, and not a subdomain or a look-alike', () => {
    expect(isShortLinkHost('bit.ly')).toBe(true);
    expect(isShortLinkHost('T.CO')).toBe(true);
    expect(isShortLinkHost('t.co.')).toBe(true);
    expect(isShortLinkHost('evil.bit.ly')).toBe(false);
    expect(isShortLinkHost('bit.ly.evil.example')).toBe(false);
    expect(isShortLinkHost('example.com')).toBe(false);
    expect(new Set(SHORT_LINK_HOSTS).size).toBe(SHORT_LINK_HOSTS.length);
  });
});

describe('hostOfUrl and soleUrlOf', () => {
  it('reads the lowercase host of an http(s) URL only', () => {
    expect(hostOfUrl('https://Sub.Example.com:8443/x')).toBe('sub.example.com');
    expect(hostOfUrl('https://example.com./x')).toBe('example.com');
    expect(hostOfUrl('ftp://example.com')).toBeNull();
    expect(hostOfUrl('nope')).toBeNull();
  });

  it('finds the URL when the text is only that', () => {
    expect(soleUrlOf('  https://example.com/a?b=1  \n')).toBe('https://example.com/a?b=1');
    expect(soleUrlOf('https://example.com/a and more')).toBeNull();
    expect(soleUrlOf('see\nhttps://example.com/a')).toBeNull();
    expect(soleUrlOf('https://example.com/a\nhttps://example.com/b')).toBeNull();
    expect(soleUrlOf('example.com')).toBeNull();
    expect(soleUrlOf('')).toBeNull();
    expect(soleUrlOf('javascript:alert(1)')).toBeNull();
  });
});
