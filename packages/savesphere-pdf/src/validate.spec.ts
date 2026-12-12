import { describe, expect, it } from 'vitest';
import { ANNOTATION_LIMITS, AnnotationInvalidError, utf8Length } from './limits.js';
import { isAnchor, isAnnotationId, isPageIndex, isQuad, isQuadList, isTextQuote, validateAnchor, validateColor, validateFontSize, validatePoint, validateSize } from './validate.js';
import { annotationBlockId, parseAnnotationBlockId } from './block-id.js';
import { annotationLayerDocId, parseAnnotationLayerDocId } from './identity.js';
import { quadBounds, quadOfRect, quadsBounds } from './geometry.js';
import { anchorOf, quadAt } from './__fixtures__/annotations.js';

describe('quads', () => {
  it('accepts 8 finite bounded numbers', () => {
    expect(isQuad(quadAt(0, 0))).toBe(true);
    expect(isQuad([1, 2, 3, 4, 5, 6, 7])).toBe(false);
    expect(isQuad([1, 2, 3, 4, 5, 6, 7, 8, 9])).toBe(false);
    expect(isQuad([1, 2, 3, 4, 5, 6, 7, Number.NaN])).toBe(false);
    expect(isQuad([1, 2, 3, 4, 5, 6, 7, Infinity])).toBe(false);
    expect(isQuad([1, 2, 3, 4, 5, 6, 7, ANNOTATION_LIMITS.maxCoordinate + 1])).toBe(false);
    expect(isQuad([1, 2, 3, 4, 5, 6, 7, '8'])).toBe(false);
    expect(isQuad('quad')).toBe(false);
  });

  it('bounds the number of quads at both ends', () => {
    expect(isQuadList([])).toBe(false);
    expect(isQuadList(Array.from({ length: ANNOTATION_LIMITS.maxQuadsPerAnnotation }, () => quadAt(0, 0)))).toBe(true);
    expect(isQuadList(Array.from({ length: ANNOTATION_LIMITS.maxQuadsPerAnnotation + 1 }, () => quadAt(0, 0)))).toBe(false);
  });

  it('computes bounds and a quad over a rectangle', () => {
    expect(quadBounds(quadAt(10, 20, 30, 5))).toEqual({ x0: 10, y0: 20, x1: 40, y1: 25 });
    expect(quadsBounds([quadAt(0, 0, 10, 10), quadAt(50, 60, 10, 10)])).toEqual({ x0: 0, y0: 0, x1: 60, y1: 70 });
    expect(quadsBounds([])).toBeUndefined();
    expect(quadOfRect(10, 20, 40, 25)).toEqual(quadAt(10, 20, 30, 5));
  });
});

describe('anchors', () => {
  it('validates and copies a good anchor', () => {
    const anchor = anchorOf(3);
    const copy = validateAnchor(anchor);
    expect(copy).toEqual(anchor);
    expect(copy).not.toBe(anchor);
    expect(copy.quads[0]).not.toBe(anchor.quads[0]);
    expect(isAnchor(anchor)).toBe(true);
  });

  it('refuses hostile and oversized anchors', () => {
    const bad = (value: unknown): void => expect(() => validateAnchor(value)).toThrow(AnnotationInvalidError);
    bad(null);
    bad('x');
    bad([]);
    bad({ ...anchorOf(), pageIndex: -1 });
    bad({ ...anchorOf(), pageIndex: 1.5 });
    bad({ ...anchorOf(), pageIndex: ANNOTATION_LIMITS.maxPageIndex + 1 });
    bad({ ...anchorOf(), quads: [] });
    bad({ ...anchorOf(), quads: [[1, 2, 3]] });
    bad({ ...anchorOf(), quote: { exact: '', prefix: '', suffix: '' } });
    bad({ ...anchorOf(), quote: { exact: 'x'.repeat(ANNOTATION_LIMITS.maxQuoteChars + 1), prefix: '', suffix: '' } });
    bad({ ...anchorOf(), quote: { exact: 'x', prefix: 'p'.repeat(ANNOTATION_LIMITS.maxContextChars + 1), suffix: '' } });
    bad({ ...anchorOf(), quote: { exact: 'x', prefix: '', suffix: 's'.repeat(ANNOTATION_LIMITS.maxContextChars + 1) } });
    bad({ ...anchorOf(), quote: { exact: 1, prefix: '', suffix: '' } });
    expect(isTextQuote({ exact: 'x'.repeat(ANNOTATION_LIMITS.maxQuoteChars), prefix: '', suffix: '' })).toBe(true);
  });

  it('keeps only the known fields of an anchor', () => {
    const polluted = JSON.parse('{"pageIndex":0,"quads":[[0,0,1,0,0,1,1,1]],"quote":{"exact":"a","prefix":"","suffix":"","__proto__":{"x":1}},"extra":1}') as unknown;
    expect(Object.keys(validateAnchor(polluted)).sort()).toEqual(['pageIndex', 'quads', 'quote']);
  });
});

describe('ids, pages, colours and geometry values', () => {
  it('bounds ids and reserves the ink id', () => {
    expect(isAnnotationId('0198a3-B_z')).toBe(true);
    expect(isAnnotationId('')).toBe(false);
    expect(isAnnotationId('a'.repeat(41))).toBe(false);
    expect(isAnnotationId('a b')).toBe(false);
    expect(isAnnotationId('a.b')).toBe(false);
    expect(isAnnotationId('ink')).toBe(false);
    expect(isAnnotationId(5)).toBe(false);
  });

  it('bounds page indexes', () => {
    expect(isPageIndex(0)).toBe(true);
    expect(isPageIndex(ANNOTATION_LIMITS.maxPageIndex)).toBe(true);
    expect(isPageIndex(ANNOTATION_LIMITS.maxPageIndex + 1)).toBe(false);
    expect(isPageIndex(-1)).toBe(false);
    expect(isPageIndex('1')).toBe(false);
  });

  it('validates colours, points, sizes and font sizes', () => {
    expect(validateColor('#ffeb3b')).toBe('#ffeb3b');
    expect(() => validateColor('#FFEB3B')).toThrow(AnnotationInvalidError);
    expect(() => validateColor('red')).toThrow(AnnotationInvalidError);
    expect(validatePoint([1, 2])).toEqual([1, 2]);
    expect(() => validatePoint([1, Number.NaN])).toThrow(AnnotationInvalidError);
    expect(() => validatePoint([1])).toThrow(AnnotationInvalidError);
    expect(validateSize([10, 20])).toEqual([10, 20]);
    expect(() => validateSize([0, 20])).toThrow(AnnotationInvalidError);
    expect(() => validateSize([10, ANNOTATION_LIMITS.maxBoxSize + 1])).toThrow(AnnotationInvalidError);
    expect(validateFontSize(12)).toBe(12);
    expect(() => validateFontSize(3)).toThrow(AnnotationInvalidError);
    expect(() => validateFontSize(201)).toThrow(AnnotationInvalidError);
  });
});

describe('block ids and the layer identity', () => {
  it('round-trips an annotation block id and stays under the index limit', () => {
    const id = 'a'.repeat(40);
    const block = annotationBlockId(ANNOTATION_LIMITS.maxPageIndex, id);
    expect(block.length).toBeLessThanOrEqual(64);
    expect(parseAnnotationBlockId(block)).toEqual({ pageIndex: ANNOTATION_LIMITS.maxPageIndex, annotationId: id });
    expect(parseAnnotationBlockId('p3.ink')).toEqual({ pageIndex: 3, annotationId: 'ink' });
    expect(annotationBlockId(0, 'ink')).toBe('p0.ink');
  });

  it('refuses what is not a block id', () => {
    expect(parseAnnotationBlockId('p03.abc')).toBeUndefined();
    expect(parseAnnotationBlockId('p10000.abc')).toBeUndefined();
    expect(parseAnnotationBlockId('3.abc')).toBeUndefined();
    expect(parseAnnotationBlockId('p3.')).toBeUndefined();
    expect(parseAnnotationBlockId('p3.a b')).toBeUndefined();
    expect(() => annotationBlockId(-1, 'a')).toThrow(RangeError);
    expect(() => annotationBlockId(1, 'a b')).toThrow(RangeError);
  });

  it('derives the layer doc id from the attachment and the exact bytes', () => {
    const sha = 'ab'.repeat(32);
    const docId = annotationLayerDocId('att-1', sha);
    expect(docId).toBe(`pdf-annotations:att-1:${sha}`);
    expect(parseAnnotationLayerDocId(docId)).toEqual({ attachmentId: 'att-1', sourceSha256: sha });
    expect(annotationLayerDocId('att-1', 'cd'.repeat(32))).not.toBe(docId);
    expect(() => annotationLayerDocId('att-1', 'nothex')).toThrow(RangeError);
    expect(() => annotationLayerDocId('a:b', sha)).toThrow(RangeError);
    expect(parseAnnotationLayerDocId('note-body:x')).toBeUndefined();
  });
});

describe('utf8Length', () => {
  it('matches the platform encoder', () => {
    const enc = new TextEncoder();
    for (const s of ['', 'abc', 'é', '€', '😀', 'a😀b', '\ud800', 'x\udc00y', '日本語']) expect(utf8Length(s)).toBe(enc.encode(s).length);
  });
});
