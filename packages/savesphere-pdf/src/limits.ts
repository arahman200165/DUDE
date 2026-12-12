/**
 * The ceilings of a `pdf-annotations` document (32-SS4, Milestone 976, PD-226, PD-161). The Hub keeps the PD-161 sync ceilings (4 MiB of document state, 256 KiB per update, 64 KiB per
 * transaction); these are the model's own bounds, chosen so a full layer stays well inside them: 5,000 annotations at about 200 bytes of structure plus the text caps is far under 4 MiB,
 * and a single annotation write (the largest is a 64-quad markup or a 10,000-character text box) is far under one transaction. Ink on a page is bounded by the ink engine's own limits
 * (`INK_LIMITS`: 4,000 strokes per page container, 3 MiB of encoded ink per document, counted across every page).
 *
 * The write helpers refuse a change that would pass a limit. Merged state can pass one (two replicas each add the last annotation of a page), so `AnnotationLayer.status()` flags it
 * instead of the merge rejecting it, as the ink store does.
 */
export const ANNOTATION_LIMITS = {
  /** Page indexes run 0 to this value: a layer covers at most 10,000 pages. */
  maxPageIndex: 9_999,
  /** Markup, comments and text boxes on one page (ink is not counted: it has its own container). */
  maxAnnotationsPerPage: 500,
  /** Markup, comments and text boxes in one layer. */
  maxAnnotationsPerDoc: 5_000,
  /** Quads in one markup annotation (one per selected line or word run). */
  maxQuadsPerAnnotation: 64,
  /** An annotation ID. */
  maxIdChars: 40,
  /** The quoted text of a markup anchor. */
  maxQuoteChars: 2_000,
  /** The text before and after the quote that tells repeated text apart. */
  maxContextChars: 64,
  /** A comment body, in UTF-16 code units. */
  maxCommentChars: 10_000,
  /** A text box's text, in UTF-16 code units. */
  maxTextBoxChars: 10_000,
  /** Comment and text-box text on one page, in UTF-8 bytes. */
  maxTextBytesPerPage: 128 * 1024,
  /** Comment and text-box text in one layer, in UTF-8 bytes. */
  maxTextBytesPerDoc: 1024 * 1024,
  /** Every coordinate, in PDF user-space units, must lie within this distance of the origin (a PDF page is at most 14,400 units a side in Acrobat's limits; this is generous). */
  maxCoordinate: 200_000,
  /** The text-box font size, in points. */
  minFontSize: 4,
  maxFontSize: 200,
  /** The text-box size, in user-space units. */
  minBoxSize: 1,
  maxBoxSize: 200_000,
  /** Annotation passages one layer yields (comments, text boxes and one per page of ink). */
  maxPassages: 10_000,
} as const;

export type AnnotationLimitReason = 'page-count' | 'doc-count' | 'page-text-bytes' | 'doc-text-bytes';

/** A write that would pass a limit. The document is unchanged. */
export class AnnotationLimitError extends Error {
  constructor(
    readonly reason: AnnotationLimitReason,
    message: string,
  ) {
    super(message);
    this.name = 'AnnotationLimitError';
  }
}

/** Input that is not an acceptable annotation, anchor or quad. The document is unchanged. */
export class AnnotationInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnnotationInvalidError';
  }
}

/** UTF-8 length of a string without a text encoder (lone surrogates count as three bytes, as they encode to U+FFFD). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}
