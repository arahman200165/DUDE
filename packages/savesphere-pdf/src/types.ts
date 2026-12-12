/**
 * The vocabulary of the PDF annotation layer (32-SS4, Milestone 976, PD-225, PD-226). Yjs-free: this file, `validate`, `geometry`, `resolve-anchor`, `block-id` and `identity` make up the
 * `./anchors` entry point.
 *
 * Coordinates. Every quad, point and box is in **PDF user space of the page's own coordinate system: before `/Rotate` and before any scale** (origin where the page puts it, y up, 1 unit =
 * 1/72 inch for a default page). A viewer maps them to the screen with the page's rotation and the current zoom, so an annotation survives zoom, rotation and a re-render. Ink is the one
 * exception, because the ink engine's unit is a CSS pixel (PD-219, `PORTABLE_UNIT_CM`): ink coordinates are in **page space**, the un-rotated page at 100 % zoom, 1 unit = 1/96 inch, origin at
 * the top-left corner of the page's un-rotated crop box, y down.
 */

/** The text-markup annotations: a highlight, an underline and a strike-out over a text selection. */
export const MARKUP_KINDS = ['highlight', 'underline', 'strikeout'] as const;
export type MarkupKind = (typeof MARKUP_KINDS)[number];

/** Every annotation kind of the layer. `ink` annotations are not entries of the per-page map: a page's strokes live in its ink container (`AnnotationLayer.pageInk`). */
export const ANNOTATION_KINDS = ['highlight', 'underline', 'strikeout', 'comment', 'textbox', 'ink'] as const;
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];

export const isMarkupKind = (value: unknown): value is MarkupKind => typeof value === 'string' && (MARKUP_KINDS as readonly string[]).includes(value);
export const isAnnotationKind = (value: unknown): value is AnnotationKind => typeof value === 'string' && (ANNOTATION_KINDS as readonly string[]).includes(value);

/** A quadrilateral in PDF `QuadPoints` order: `[x1, y1, x2, y2, x3, y3, x4, y4]`, finite, in user space. */
export type Quad = [number, number, number, number, number, number, number, number];

/** The selected text with the text just before and after it, so a repeated phrase can be told apart and the anchor can be found again when the page text shifts. */
export interface TextQuote {
  exact: string;
  prefix: string;
  suffix: string;
}

/** Where a markup annotation sits: the page, the quads in user space, and the quoted text. */
export interface Anchor {
  /** 0-based. */
  pageIndex: number;
  quads: Quad[];
  quote: TextQuote;
}

/** What a comment is attached to: a point on the page, or a markup annotation of the same page. */
export type CommentTarget = { point: [number, number] } | { annotationId: string };

interface AnnotationBase {
  id: string;
  pageIndex: number;
  /** `#rrggbb`, or absent for the kind's default colour. */
  color?: string;
  /** Milliseconds since the epoch, as the writer's clock said. */
  createdAt?: number;
}

export interface MarkupAnnotation extends AnnotationBase {
  kind: MarkupKind;
  anchor: Anchor;
}

export interface CommentAnnotation extends AnnotationBase {
  kind: 'comment';
  target: CommentTarget;
  /** The body now. The live `Y.Text` is `AnnotationLayer.text`. */
  text: string;
}

export interface TextBoxRect {
  /** The top-left corner in user space (the box extends right and down in the viewer; the model stores the corner the writer chose). */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextBoxAnnotation extends AnnotationBase {
  kind: 'textbox';
  rect: TextBoxRect;
  /** Points. */
  fontSize: number;
  text: string;
}

export type LayerAnnotation = MarkupAnnotation | CommentAnnotation | TextBoxAnnotation;

/** Default colours, as content (they are the colours the PDF export writes), never theme tokens. */
export const DEFAULT_ANNOTATION_COLORS: Readonly<Record<'highlight' | 'underline' | 'strikeout' | 'comment' | 'textbox', string>> = {
  highlight: '#ffeb3b',
  underline: '#1e88e5',
  strikeout: '#e53935',
  comment: '#fdd835',
  textbox: '#000000',
};
export const DEFAULT_TEXTBOX_FONT_SIZE = 12;

/** The search-passage kind of annotation text (PD-232). */
export const ANNOTATION_PASSAGE_KIND = 'annotation';

/** One searchable piece of annotation text with its page anchor. `annotationId` is `ANNOTATION_INK_ID` for the recognized handwriting of a page's ink. */
export interface AnnotationPassage {
  kind: typeof ANNOTATION_PASSAGE_KIND;
  pageIndex: number;
  annotationId: string;
  text: string;
}

/** The reserved annotation ID of a page's ink in a passage or a block ID. No other annotation may use it. */
export const ANNOTATION_INK_ID = 'ink';
