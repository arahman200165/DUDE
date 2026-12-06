import { describe, expect, it } from 'vitest';
import { HIGHLIGHT_CLOSE, HIGHLIGHT_OPEN, parseHighlighted, toFtsQuery } from './fts-query.js';

describe('toFtsQuery', () => {
  it('quotes every term, ANDs them, and prefixes only the last', () => {
    expect(toFtsQuery('hello world')).toBe('"hello" "world"*');
    expect(toFtsQuery('hello world ')).toBe('"hello" "world"');
    expect(toFtsQuery('hello', { prefixLast: false })).toBe('"hello"');
  });

  it('keeps a balanced quoted run as a phrase and never prefixes it', () => {
    expect(toFtsQuery('"exact phrase" other')).toBe('"exact phrase" "other"*');
    expect(toFtsQuery('other "exact phrase"')).toBe('"other" "exact phrase"');
  });

  it('ignores an unbalanced quote', () => {
    expect(toFtsQuery('say "hello')).toBe('"say" "hello"*');
  });

  it('turns every FTS5 operator and punctuation into plain terms', () => {
    expect(toFtsQuery('foo AND bar OR NOT baz NEAR(a b)')).toBe('"foo" "AND" "bar" "OR" "NOT" "baz" "NEAR" "a" "b"*');
    expect(toFtsQuery('title:secret ^start -neg +pos c++ *')).toBe('"title" "secret" "start" "neg" "pos" "c"*');
  });

  it('returns null when nothing is searchable', () => {
    for (const input of ['', '   ', '"', '""', '*-+()^:', '"" ""']) expect(toFtsQuery(input)).toBeNull();
  });

  it('keeps letters and digits from any script and combining marks', () => {
    expect(toFtsQuery('Café 東京 é')).toBe('"Café" "東京" "é"*');
    expect(toFtsQuery('v2.0.1')).toBe('"v2" "0" "1"*');
  });
});

describe('parseHighlighted', () => {
  const mark = (s: string): string => s.replace(/\[/g, HIGHLIGHT_OPEN).replace(/\]/g, HIGHLIGHT_CLOSE);

  it('removes the markers and reports the matched runs as UTF-16 ranges', () => {
    const out = parseHighlighted(mark('a [quick] fox and a [lazy] dog'));
    expect(out.text).toBe('a quick fox and a lazy dog');
    expect(out.ranges).toEqual([{ start: 2, end: 7 }, { start: 18, end: 22 }]);
    expect(out.ranges.map((r) => out.text.slice(r.start, r.end))).toEqual(['quick', 'lazy']);
  });

  it('counts astral characters as two code units, like slice does', () => {
    const out = parseHighlighted(mark('😀 [café] 😀'));
    expect(out.ranges.map((r) => out.text.slice(r.start, r.end))).toEqual(['café']);
  });

  it('never lets user markup through as anything but plain text', () => {
    const out = parseHighlighted(mark('<img src=x onerror=alert(1)> [<b>bold</b>]'));
    expect(out.text).toBe('<img src=x onerror=alert(1)> <b>bold</b>');
    expect(out.ranges).toEqual([{ start: 29, end: 40 }]);
  });

  it('tolerates unbalanced, nested and empty markers', () => {
    expect(parseHighlighted(mark('a ] b')).ranges).toEqual([]);
    expect(parseHighlighted(mark('a [b c')).ranges).toEqual([{ start: 2, end: 5 }]);
    expect(parseHighlighted(mark('a [b [c] d]')).ranges).toEqual([{ start: 2, end: 5 }]);
    expect(parseHighlighted(mark('a [] b')).ranges).toEqual([]);
    expect(parseHighlighted('')).toEqual({ text: '', ranges: [] });
  });
});
