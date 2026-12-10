/** One minimal Tiptap instance per text element, bound to the element's Y.XmlFragment (PD-233). Inline marks only (the note schema's marks). */
import * as Y from 'yjs';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';

export function mountTiptap(host: HTMLElement, fragment: Y.XmlFragment): Editor {
  return new Editor({
    element: host,
    extensions: [
      // minimal: paragraphs + bold/italic/code/strike/link, no block nodes; the history is Yjs's (undoRedo off)
      StarterKit.configure({ undoRedo: false, heading: false, blockquote: false, bulletList: false, orderedList: false, listItem: false, codeBlock: false, horizontalRule: false }),
      Collaboration.configure({ fragment }),
    ],
    editorProps: { attributes: { style: 'outline:none;min-height:1em' } },
  });
}
