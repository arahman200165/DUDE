import { describe, expect, it } from 'vitest';
import { toFtsQuery } from './fts-query.js';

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
