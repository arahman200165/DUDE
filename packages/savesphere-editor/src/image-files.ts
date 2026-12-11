import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

/** How many image files one paste or drop hands to the host (a screenshot tool or a folder drag can carry hundreds). */
export const IMAGE_FILES_PER_GESTURE = 10;

export interface ImageFilesOptions {
  /**
   * Image files arrived by paste or drop. `at` is the document position of the caret (paste) or of the drop point; the host validates, uploads and inserts them (with `insertImage`
   * and `at`), and reports a failure itself. Return true to take the files (the default action is cancelled), false to leave the gesture alone (the host cannot add images).
   */
  onFiles: (files: readonly File[], at: number, source: 'paste' | 'drop') => boolean;
}

/** The image files a clipboard or drag payload carries, in order, capped. Only `image/*` files: a text file or a PDF is left to its own handling. */
export function imageFilesOf(transfer: { readonly files?: ArrayLike<File> | null } | null | undefined): readonly File[] {
  const files = transfer?.files ? Array.from(transfer.files) : [];
  return files.filter(file => file.type.toLowerCase().startsWith('image/')).slice(0, IMAGE_FILES_PER_GESTURE);
}

/** True when the clipboard carries real text next to the picture (a copied table cell or a rich snippet): then the text paste wins, as it always did. */
export const clipboardHasText = (transfer: { getData: (type: string) => string } | null | undefined): boolean => (transfer?.getData('text/plain') ?? '').trim() !== '';

const key = new PluginKey('saveSphereImageFiles');

/**
 * Paste and drop of image files into the note (PD-223). A plugin, not DOM listeners on the host, so it sees the editor's own selection and the ProseMirror drop position. It never
 * reads or uploads a file: the host is handed the files and the position and decides (the web shell validates against the PD-236 limits, uploads an attachment of the note and
 * inserts the `image` node in one undoable transaction). Without `onFiles` the extension is not added.
 */
export const ImageFiles = Extension.create<ImageFilesOptions>({
  name: 'imageFiles',

  addOptions() {
    return { onFiles: () => false };
  },

  addProseMirrorPlugins() {
    const onFiles = this.options.onFiles;
    return [
      new Plugin({
        key,
        props: {
          handlePaste: (view, event) => {
            if (!view.editable) return false;
            const transfer = (event as ClipboardEvent).clipboardData;
            const files = imageFilesOf(transfer);
            if (files.length === 0 || clipboardHasText(transfer)) return false;
            const handled = onFiles(files, view.state.selection.from, 'paste');
            if (handled) event.preventDefault();
            return handled;
          },
          handleDrop: (view, event) => {
            if (!view.editable) return false;
            const files = imageFilesOf((event as DragEvent).dataTransfer);
            if (files.length === 0) return false;
            let at = view.state.selection.from;
            try {
              at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? at;
            } catch {
              // no layout to hit-test (a headless view): the caret is the best place left
            }
            const handled = onFiles(files, at, 'drop');
            if (handled) event.preventDefault();
            return handled;
          },
        },
      }),
    ];
  },
});
