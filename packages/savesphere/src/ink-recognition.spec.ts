import { describe, expect, it } from 'vitest';
import { RECOGNITION_LIMITS, recognitionText, sanitizeRecognizedInk } from './ink-recognition.js';

describe('sanitizeRecognizedInk', () => {
  it('cleans text, drops empty lines and keeps only known, distinct stroke IDs', () => {
    const out = sanitizeRecognizedInk({ lines: [{ text: '  Hel\u0000lo \t world\n', strokeIds: ['a', 'a', 'zz', 'b'] }, { text: ' \n ' }, { text: 'second' }], confidence: 0.4 }, new Set(['a', 'b']));
    expect(out).toEqual({ lines: [{ text: 'Hel lo world', strokeIds: ['a', 'b'] }, { text: 'second', strokeIds: [] }], confidence: 0.4 });
    expect(recognitionText(out.lines)).toBe('Hel lo world\nsecond');
  });

  it('keeps every stroke ID when no known set is given, and clamps or drops the confidence', () => {
    expect(sanitizeRecognizedInk({ lines: [{ text: 'x', strokeIds: ['q'] }], confidence: 7 })).toEqual({ lines: [{ text: 'x', strokeIds: ['q'] }], confidence: 1 });
    expect(sanitizeRecognizedInk({ lines: [], confidence: Number.NaN })).toEqual({ lines: [] });
  });

  it('applies the bounds: line count, line length and total text', () => {
    const many = Array.from({ length: RECOGNITION_LIMITS.maxLines + 50 }, (_, i) => ({ text: `l${i}` }));
    expect(sanitizeRecognizedInk({ lines: many }).lines).toHaveLength(RECOGNITION_LIMITS.maxLines);
    expect(sanitizeRecognizedInk({ lines: [{ text: 'x'.repeat(RECOGNITION_LIMITS.maxLineChars * 3) }] }).lines[0]!.text).toHaveLength(RECOGNITION_LIMITS.maxLineChars);
    const big = Array.from({ length: 100 }, () => ({ text: 'y'.repeat(RECOGNITION_LIMITS.maxLineChars) }));
    const total = recognitionText(sanitizeRecognizedInk({ lines: big }).lines).length;
    expect(total).toBeLessThanOrEqual(RECOGNITION_LIMITS.maxTotalChars);
    expect(total).toBeGreaterThan(RECOGNITION_LIMITS.maxTotalChars - 2 * RECOGNITION_LIMITS.maxLineChars);
  });
});
