import { describe, expect, it } from 'vitest';
import { MAX_CANDIDATES, MAX_OCCURRENCES, resolveAnchor } from './resolve-anchor.js';
import type { TextQuote } from './types.js';

const quote = (exact: string, prefix = '', suffix = ''): { quote: TextQuote } => ({ quote: { exact, prefix, suffix } });
const slice = (text: string, r: { start: number; end: number } | undefined): string | undefined => (r === undefined ? undefined : text.slice(r.start, r.end));

describe('resolveAnchor', () => {
  const page = 'Once upon a time the quick brown fox jumped over the lazy dog.';

  it('exact: the quote occurs once with its context', () => {
    const r = resolveAnchor(quote('the quick brown fox', 'a time ', ' jumped over'), page);
    expect(r.status).toBe('exact');
    expect(slice(page, r.range)).toBe('the quick brown fox');
    expect(r.occurrences).toBe(1);
  });

  it('exact: the context tells repeated text apart', () => {
    const text = 'red apple, green apple, blue apple';
    const r = resolveAnchor(quote('apple', 'green ', ', blue'), text);
    expect(r.status).toBe('exact');
    expect(r.range).toEqual({ start: 'red apple, green '.length, end: 'red apple, green apple'.length });
    expect(r.occurrences).toBe(3);
  });

  it('exact: a different spacing or line break of the same words is not a change', () => {
    const r = resolveAnchor(quote('the quick brown fox', 'a time ', ' jumped over'), 'Once upon a time the\n  quick brown   fox\njumped over the lazy dog.');
    expect(r.status).toBe('exact');
    expect(slice('Once upon a time the\n  quick brown   fox\njumped over the lazy dog.', r.range)).toBe('the\n  quick brown   fox');
  });

  it('exact: a quote at the page edges needs an empty prefix and suffix', () => {
    expect(resolveAnchor(quote('Once upon', '', ' a time'), page).status).toBe('exact');
    expect(resolveAnchor(quote('lazy dog.', 'over the ', ''), page).status).toBe('exact');
  });

  it('relocated: the only occurrence, with changed context', () => {
    const r = resolveAnchor(quote('the quick brown fox', 'a long time ago ', ' leaped over'), page);
    expect(r.status).toBe('relocated');
    expect(slice(page, r.range)).toBe('the quick brown fox');
  });

  it('relocated: text added after a quote that ended the page', () => {
    const r = resolveAnchor(quote('lazy dog.', 'over the ', ''), `${page} Footer 12`);
    expect(r.status).toBe('relocated');
  });

  it('relocated: several occurrences, one with clearly more context left', () => {
    const text = 'cat sat. the dog sat on the mat. a cat sat.';
    // The anchor was "the dog sat" with "cat sat. " before it and " on the mat" after: only the second sentence still shares context.
    const r = resolveAnchor(quote('sat', 'the dog ', ' on the mat. a'), text);
    expect(r.status).toBe('exact');
    const moved = resolveAnchor(quote('sat', 'the dog ', ' on a mat.'), text);
    expect(moved.status).toBe('relocated');
    expect(moved.range).toEqual({ start: text.indexOf('sat on the mat'), end: text.indexOf('sat on the mat') + 3 });
  });

  it('ambiguous: identical context repeats', () => {
    const text = 'see note: yes. see note: yes.';
    const r = resolveAnchor(quote('note', 'see ', ': yes.'), text);
    expect(r.status).toBe('ambiguous');
    expect(r.range).toBeUndefined();
    expect(r.candidates).toHaveLength(2);
    expect(r.occurrences).toBe(2);
  });

  it('ambiguous: repeated text and no context in common', () => {
    const r = resolveAnchor(quote('fox', 'zzz ', ' qqq'), 'a fox, the fox, one fox');
    expect(r.status).toBe('ambiguous');
    expect(r.candidates.length).toBe(3);
  });

  it('ambiguous: more occurrences than are searched, and candidates stay bounded', () => {
    const many = 'x '.repeat(MAX_OCCURRENCES + 10);
    const r = resolveAnchor(quote('x', 'q', 'q'), many);
    expect(r.status).toBe('ambiguous');
    expect(r.candidates.length).toBeLessThanOrEqual(MAX_CANDIDATES);
    expect(r.occurrences).toBe(MAX_OCCURRENCES);
  });

  it('lost: the quote is gone, or empty', () => {
    expect(resolveAnchor(quote('the slow brown fox', 'a time ', ' jumped'), page)).toEqual({ status: 'lost', candidates: [], occurrences: 0 });
    expect(resolveAnchor(quote('anything'), '').status).toBe('lost');
    expect(resolveAnchor(quote('   ', 'a', 'b'), page).status).toBe('lost');
  });

  it('compares letters and case as they are', () => {
    expect(resolveAnchor(quote('The Quick'), page).status).toBe('lost');
  });

  it('maps offsets back into the text that was passed in', () => {
    const text = '  lead\n\n  in   the   middle   of text ';
    const r = resolveAnchor(quote('in the middle', 'lead', 'of text'), text);
    expect(r.status).toBe('exact');
    expect(slice(text, r.range)).toBe('in   the   middle');
  });
});
