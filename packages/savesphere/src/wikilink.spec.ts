import { describe, expect, it } from 'vitest';
import { formatWikilink, parseWikilinks } from './wikilink.js';

describe('parseWikilinks', () => {
  it('reads a plain title', () => {
    const [token] = parseWikilinks('see [[Project plan]] today');
    expect(token).toMatchObject({ title: 'Project plan', start: 4, end: 20, raw: '[[Project plan]]' });
    expect(token.blockId).toBeUndefined();
    expect(token.label).toBeUndefined();
  });

  it('reads a block reference and a label, alone and together', () => {
    expect(parseWikilinks('[[Plan#^b1x2]]')[0]).toMatchObject({ title: 'Plan', blockId: 'b1x2' });
    expect(parseWikilinks('[[Plan|the plan]]')[0]).toMatchObject({ title: 'Plan', label: 'the plan' });
    expect(parseWikilinks('[[Plan#^b1x2|the plan]]')[0]).toMatchObject({ title: 'Plan', blockId: 'b1x2', label: 'the plan' });
  });

  it('finds several links in order', () => {
    expect(parseWikilinks('[[A]] and [[B|b]]').map((t) => t.title)).toEqual(['A', 'B']);
  });

  it('honours escapes inside and outside a link', () => {
    expect(parseWikilinks('[[a\\|b|label]]')[0]).toMatchObject({ title: 'a|b', label: 'label' });
    expect(parseWikilinks('[[a\\]\\]b]]')[0]).toMatchObject({ title: 'a]]b' });
    expect(parseWikilinks('[[a\\#^b]]')[0]).toMatchObject({ title: 'a#^b' });
    expect(parseWikilinks('\\[[not a link]]')).toEqual([]);
  });

  it('leaves malformed links as text', () => {
    expect(parseWikilinks('[[]]')).toEqual([]);
    expect(parseWikilinks('[[unterminated')).toEqual([]);
    expect(parseWikilinks('[[across\nlines]]')).toEqual([]);
    expect(parseWikilinks('[[Plan#^bad id]]')).toEqual([]);
    expect(parseWikilinks('[[Plan#^]]')).toEqual([]);
    expect(parseWikilinks('[x] [[ok]]').map((t) => t.title)).toEqual(['ok']);
  });

  it('treats an empty label as no label', () => {
    expect(parseWikilinks('[[A|]]')[0].label).toBeUndefined();
  });
});

describe('formatWikilink', () => {
  it('writes the canonical forms', () => {
    expect(formatWikilink({ title: 'A' })).toBe('[[A]]');
    expect(formatWikilink({ title: 'A', blockId: 'b1' })).toBe('[[A#^b1]]');
    expect(formatWikilink({ title: 'A', label: 'x' })).toBe('[[A|x]]');
    expect(formatWikilink({ title: 'A', blockId: 'b1', label: 'x' })).toBe('[[A#^b1|x]]');
  });

  it('round-trips awkward titles and labels', () => {
    const cases = [
      { title: 'a|b]] [[c' },
      { title: 'back\\slash', label: 'end\\' },
      { title: 'x#^y', blockId: 'b-2_z', label: 'a|b' },
      { title: 'unicode é中', label: ']]' },
    ];
    for (const parts of cases) {
      const tokens = parseWikilinks('pre ' + formatWikilink(parts) + ' post');
      expect(tokens).toHaveLength(1);
      expect(tokens[0]).toMatchObject(parts);
    }
  });
});
