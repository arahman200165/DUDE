import { ANNOTATION_LIMITS, AnnotationInvalidError } from './limits.js';
import { ANNOTATION_INK_ID, type Anchor, type Quad, type TextQuote } from './types.js';

const ID_RE = /^[A-Za-z0-9_-]+$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function isFiniteCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= ANNOTATION_LIMITS.maxCoordinate;
}

export function isPageIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= ANNOTATION_LIMITS.maxPageIndex;
}

/** An annotation ID: 1 to 40 characters of `A-Z a-z 0-9 _ -`, and not the reserved ink ID. */
export function isAnnotationId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= ANNOTATION_LIMITS.maxIdChars && ID_RE.test(value) && value !== ANNOTATION_INK_ID;
}

/** A colour of an annotation: `#rrggbb` in lower case. */
export const isAnnotationColor = (value: unknown): value is string => typeof value === 'string' && COLOR_RE.test(value);

export function isQuad(value: unknown): value is Quad {
  return Array.isArray(value) && value.length === 8 && value.every(isFiniteCoordinate);
}

/** A list of 1 to `maxQuadsPerAnnotation` quads, each of 8 finite bounded numbers. */
export function isQuadList(value: unknown): value is Quad[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= ANNOTATION_LIMITS.maxQuadsPerAnnotation && value.every(isQuad);
}

/** The quote: an exact text of 1 to 2,000 characters and a prefix and suffix of at most 64 each. */
export function isTextQuote(value: unknown): value is TextQuote {
  if (!isObject(value)) return false;
  const { exact, prefix, suffix } = value;
  return (
    typeof exact === 'string' && exact.length >= 1 && exact.length <= ANNOTATION_LIMITS.maxQuoteChars &&
    typeof prefix === 'string' && prefix.length <= ANNOTATION_LIMITS.maxContextChars &&
    typeof suffix === 'string' && suffix.length <= ANNOTATION_LIMITS.maxContextChars
  );
}

/** Whether `value` is an anchor: a page index, 1 to 64 quads in user space and a quote. */
export function isAnchor(value: unknown): value is Anchor {
  return isObject(value) && isPageIndex(value['pageIndex']) && isQuadList(value['quads']) && isTextQuote(value['quote']);
}

/** Returns a copy of a valid anchor (only the known fields; the arrays and strings are copied) or throws `AnnotationInvalidError`. */
export function validateAnchor(value: unknown): Anchor {
  if (!isObject(value)) throw new AnnotationInvalidError('An anchor must be an object.');
  if (!isPageIndex(value['pageIndex'])) throw new AnnotationInvalidError(`An anchor's page index must be an integer from 0 to ${ANNOTATION_LIMITS.maxPageIndex}.`);
  if (!isQuadList(value['quads'])) {
    throw new AnnotationInvalidError(`An anchor needs 1 to ${ANNOTATION_LIMITS.maxQuadsPerAnnotation} quads of 8 finite numbers within ${ANNOTATION_LIMITS.maxCoordinate} units of the origin.`);
  }
  if (!isTextQuote(value['quote'])) {
    throw new AnnotationInvalidError(`An anchor's quote needs 1 to ${ANNOTATION_LIMITS.maxQuoteChars} characters of text and at most ${ANNOTATION_LIMITS.maxContextChars} characters each of prefix and suffix.`);
  }
  const quote = value['quote'];
  return {
    pageIndex: value['pageIndex'],
    quads: value['quads'].map((q) => [...q] as Quad),
    quote: { exact: quote.exact, prefix: quote.prefix, suffix: quote.suffix },
  };
}

export function validateAnnotationId(value: unknown): string {
  if (!isAnnotationId(value)) throw new AnnotationInvalidError(`An annotation ID is 1 to ${ANNOTATION_LIMITS.maxIdChars} characters of letters, digits, "_" and "-" (and not "${ANNOTATION_INK_ID}").`);
  return value;
}

export function validatePageIndex(value: unknown): number {
  if (!isPageIndex(value)) throw new AnnotationInvalidError(`A page index must be an integer from 0 to ${ANNOTATION_LIMITS.maxPageIndex}.`);
  return value;
}

export function validateColor(value: unknown): string {
  if (!isAnnotationColor(value)) throw new AnnotationInvalidError('A colour must be #rrggbb in lower case.');
  return value;
}

export function validatePoint(value: unknown): [number, number] {
  if (!Array.isArray(value) || value.length !== 2 || !value.every(isFiniteCoordinate)) throw new AnnotationInvalidError('A point must be two finite numbers within the coordinate bound.');
  return [value[0] as number, value[1] as number];
}

export function validateSize(value: unknown): [number, number] {
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= ANNOTATION_LIMITS.minBoxSize && v <= ANNOTATION_LIMITS.maxBoxSize;
  if (!Array.isArray(value) || value.length !== 2 || !ok(value[0]) || !ok(value[1])) {
    throw new AnnotationInvalidError(`A box size must be two numbers from ${ANNOTATION_LIMITS.minBoxSize} to ${ANNOTATION_LIMITS.maxBoxSize}.`);
  }
  return [value[0], value[1]];
}

export function validateFontSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < ANNOTATION_LIMITS.minFontSize || value > ANNOTATION_LIMITS.maxFontSize) {
    throw new AnnotationInvalidError(`A font size must be from ${ANNOTATION_LIMITS.minFontSize} to ${ANNOTATION_LIMITS.maxFontSize} points.`);
  }
  return value;
}
