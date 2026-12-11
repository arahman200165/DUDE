import { Extension } from '@tiptap/core';
import type * as Y from 'yjs';
import { InkRecognitionScheduler, type InkRecognitionOptions } from './ink-recognition.js';

/** The `inkRecognition` option of `createSaveSphereExtensions`: the scheduler options (`recognizer`, `idleMs`, ...) plus a hook that hands out the scheduler. */
export interface InkRecognitionExtensionOptions extends InkRecognitionOptions {
  /**
   * Called once, when the editor is created, with the running scheduler. A host keeps it to call `rescan()` (the user consented to a model download, the editor became editable) or
   * `notifyChange()`. This is the hook the Android bridge adapter (an `InkRecognizer` that talks to ML Kit through bridge messages) and the desktop host use to drive status.
   */
  onScheduler?: (scheduler: InkRecognitionScheduler) => void;
}

/**
 * Runs an `InkRecognitionScheduler` for the document for the life of the editor. Built by a factory (not `configure`) so the recognizer object is used as given: Tiptap deep-merges
 * plain-object options, which would copy an engine. Internal: reached through `createSaveSphereExtensions({ inkRecognition })`.
 */
export function createInkRecognition(document: Y.Doc, options: InkRecognitionExtensionOptions): Extension {
  let scheduler: InkRecognitionScheduler | null = null;
  return Extension.create({
    name: 'inkRecognition',

    onCreate() {
      const { onScheduler, ...rest } = options;
      const editor = this.editor;
      scheduler = new InkRecognitionScheduler({ ...rest, doc: document, isEditable: () => editor.isEditable });
      scheduler.start();
      onScheduler?.(scheduler);
    },

    onDestroy() {
      scheduler?.dispose();
      scheduler = null;
    },
  });
}
