import type * as Y from 'yjs';
import { readRecord, recordText } from '@dude-devtools/savesphere-doc';
import { ANNOTATION_LIMITS } from './limits.js';
import { annotationInkPages, annotationPages, pageInkContainerId, readPageAnnotations } from './layer.js';
import { ANNOTATION_INK_ID, ANNOTATION_PASSAGE_KIND, type AnnotationPassage } from './types.js';
import { annotationBlockId } from './block-id.js';

/**
 * The search passages of a `pdf-annotations` document (32-SS4, Milestone 976, PD-226, PD-232): the text of every comment, the text of every text box, and the recognized handwriting of every
 * page's annotation ink (read from the same `inktext:` record a note's ink block carries, so a stale record still indexes). Markup has no text of its own: the text it covers is the PDF's, which is
 * searched as the file's own text.
 *
 * Each passage has the page anchor (`pageIndex`) and the annotation ID (`ink` for a page's handwriting), in a deterministic order: by page, then comments and text boxes by ID, then the page's ink. Blank
 * text yields no passage and at most `ANNOTATION_LIMITS.maxPassages` are returned. A malformed entry or record (a hostile writer) is skipped. Nothing here writes to the document.
 *
 * The Hub derives these from its own merged state and never trusts a passage a client sends (PD-158); `annotationPassageBlockId` is the `block_id` they are stored under.
 */
export function annotationPassages(doc: Y.Doc): AnnotationPassage[] {
  const out: AnnotationPassage[] = [];
  const pages = [...new Set([...annotationPages(doc), ...annotationInkPages(doc)])].sort((a, b) => a - b);
  for (const pageIndex of pages) {
    for (const annotation of readPageAnnotations(doc, pageIndex)) {
      if (annotation.kind !== 'comment' && annotation.kind !== 'textbox') continue;
      if (annotation.text.trim().length === 0) continue;
      out.push({ kind: ANNOTATION_PASSAGE_KIND, pageIndex, annotationId: annotation.id, text: annotation.text });
      if (out.length >= ANNOTATION_LIMITS.maxPassages) return out;
    }
    const record = readRecord(doc, pageInkContainerId(pageIndex));
    const text = record === undefined ? '' : recordText(record);
    if (text.trim().length > 0) {
      out.push({ kind: ANNOTATION_PASSAGE_KIND, pageIndex, annotationId: ANNOTATION_INK_ID, text });
      if (out.length >= ANNOTATION_LIMITS.maxPassages) return out;
    }
  }
  return out;
}

/** The passage as the search index stores it: its `block_id` carries the page anchor. */
export function annotationPassageBlockId(passage: Pick<AnnotationPassage, 'pageIndex' | 'annotationId'>): string {
  return annotationBlockId(passage.pageIndex, passage.annotationId);
}
