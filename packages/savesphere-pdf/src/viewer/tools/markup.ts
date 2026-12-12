/**
 * Creating text markup and listing the layer for the outline panel (32-SS4, Milestone 978, PD-226). Framework-free; the viewer supplies the selection (`selectionToAnchors`), the layer takes the writes.
 */
import { AnnotationInvalidError, AnnotationLimitError } from '../../limits.js';
import type { AnnotationLayer } from '../../layer.js';
import type { Anchor, MarkupKind } from '../../types.js';
import type { AnnotationMarker } from '../outline.js';

export interface MarkupResult {
  /** The annotations created, one per page the selection touched. */
  readonly ids: readonly string[];
  /** The page of each created annotation (same order as `ids`). */
  readonly pageIndexes: readonly number[];
  /** Why the rest were not created (a limit, or an anchor the model refuses), as a sentence. */
  readonly error?: string;
}

/** Adds one markup annotation per anchor. Stops at the first refusal (a limit stops the rest on the same grounds) and reports it. */
export function createMarkup(layer: AnnotationLayer, anchors: readonly Anchor[], kind: MarkupKind, color: string, now: number): MarkupResult {
  const ids: string[] = [];
  const pageIndexes: number[] = [];
  for (const anchor of anchors) {
    try {
      ids.push(layer.addMarkup({ kind, anchor, color, createdAt: now }));
      pageIndexes.push(anchor.pageIndex);
    } catch (error) {
      if (error instanceof AnnotationLimitError || error instanceof AnnotationInvalidError) return { ids, pageIndexes, error: error.message };
      throw error;
    }
  }
  return { ids, pageIndexes };
}

/** What `createMarkup` needs from the viewer. */
export interface SelectionSource {
  selectionToAnchors(): Anchor[];
}

/** Marks up the viewer's current text selection. An empty selection creates nothing and is not an error. */
export function markupFromSelection(layer: AnnotationLayer, viewer: SelectionSource, kind: MarkupKind, color: string, now: number): MarkupResult {
  return createMarkup(layer, viewer.selectionToAnchors(), kind, color, now);
}

/** The panel's list of the owner's annotations: one marker per annotation, and one per page that has ink. */
export function annotationMarkers(layer: AnnotationLayer): AnnotationMarker[] {
  const markers: AnnotationMarker[] = [];
  for (const annotation of layer.list()) {
    const base = { id: annotation.id, pageIndex: annotation.pageIndex, ...(annotation.color === undefined ? {} : { color: annotation.color }) };
    if (annotation.kind === 'comment') markers.push({ ...base, kind: 'comment', label: annotation.text });
    else if (annotation.kind === 'textbox') markers.push({ ...base, kind: 'textbox', label: annotation.text });
    else markers.push({ ...base, kind: annotation.kind, label: annotation.anchor.quote.exact });
  }
  for (const page of layer.inkPages()) markers.push({ id: `ink-pg${page}`, kind: 'ink', pageIndex: page, label: '' });
  return markers;
}

/** The first words of a comment for a tooltip or an accessible name (never the whole body, which may be long). */
export function snippet(text: string, max = 60): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
