/**
 * Undo and redo for annotation work (32-SS4, Milestone 978, PD-221, PD-226). One `Y.UndoManager` scoped to the whole `pdf-annotations` document tracks exactly the local origins: the annotation
 * writes (`ANNOTATION_LOCAL_ORIGIN`) and the ink controller's (`INK_LOCAL_ORIGIN` of `savesphere-ink`'s authoring, passed in by the host). Remote updates from the Hub carry another origin and are
 * never undone from here. The manager lives as long as the layer, so scrolling a page out of view does not lose the history (the ink controller's own per-page manager does not outlive its page).
 */
import * as Y from 'yjs';

class AnnotationLocalOrigin {
  readonly name = 'pdf-annotations';
}

/** The origin of every annotation write the tools make (comments, text boxes, markup, deletes, moves). */
export const ANNOTATION_LOCAL_ORIGIN: object = new AnnotationLocalOrigin();

/** Edits closer together than this merge into one undo step (typing in a text box); gestures end a step explicitly with `stopCapturing`. */
export const UNDO_CAPTURE_MS = 400;

export function createAnnotationUndo(doc: Y.Doc, origins: readonly unknown[] = [ANNOTATION_LOCAL_ORIGIN]): Y.UndoManager {
  return new Y.UndoManager(doc, { trackedOrigins: new Set<unknown>(origins), captureTimeout: UNDO_CAPTURE_MS });
}
