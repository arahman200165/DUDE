import { ANNOTATION_LIMITS } from './limits.js';
import { ANNOTATION_INK_ID } from './types.js';
import { isAnnotationId, isPageIndex } from './validate.js';

/**
 * The `block_id` of an annotation passage in the search index (PD-232): `p<pageIndex>.<annotationId>`, for example `p12.0198a3...`, or `p12.ink` for a page's recognized handwriting. It is at most
 * 46 characters (the index allows 64) and carries the page anchor, so a search hit can open the PDF at the page without reading the layer.
 */
export function annotationBlockId(pageIndex: number, annotationId: string): string {
  if (!isPageIndex(pageIndex)) throw new RangeError('page index out of range');
  if (annotationId !== ANNOTATION_INK_ID && !isAnnotationId(annotationId)) throw new RangeError('not an annotation id');
  return `p${pageIndex}.${annotationId}`;
}

const BLOCK_ID_RE = /^p(0|[1-9][0-9]{0,3})\.([A-Za-z0-9_-]{1,40})$/;

/** The page and annotation a block ID names, or undefined when it is not an annotation block ID. */
export function parseAnnotationBlockId(blockId: string): { pageIndex: number; annotationId: string } | undefined {
  const m = BLOCK_ID_RE.exec(blockId);
  if (m === null) return undefined;
  const pageIndex = Number(m[1]);
  const annotationId = m[2]!;
  if (pageIndex > ANNOTATION_LIMITS.maxPageIndex) return undefined;
  if (annotationId !== ANNOTATION_INK_ID && !isAnnotationId(annotationId)) return undefined;
  return { pageIndex, annotationId };
}
