import type { Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { BLOCK_ID_ATTR, BLOCK_ID_NODE_NAMES } from '@dude-devtools/savesphere-doc';

/** The attribute that marks the block a search result jumped to; the web editor and the WebView page style it (an outline), nothing else reads it. */
export const BLOCK_HIGHLIGHT_ATTR = 'data-block-highlight';
export const BLOCK_HIGHLIGHT_MS = 2000;

export interface BlockPosition {
  readonly pos: number;
  /** `paragraph`, `heading`, `inkBlock`, `image`, ... */
  readonly nodeName: string;
}

/** The first node with this block ID, of any ID-carrying type (text blocks, `inkBlock` and `image`), or null. */
export function findBlockPosition(doc: PMNode, blockId: string): BlockPosition | null {
  if (blockId === '') return null;
  let found: BlockPosition | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (BLOCK_ID_NODE_NAMES.includes(node.type.name) && node.attrs[BLOCK_ID_ATTR] === blockId) found = { pos, nodeName: node.type.name };
    return found === null;
  });
  return found;
}

const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

/**
 * Scrolls the block with this ID into view and marks it for a moment (search result "jump to the place", PD-232). Returns false, touching nothing, when the document has no such block
 * (it was deleted or never reached this replica): the note then simply stays at the top. Never throws.
 */
export function revealBlock(editor: Editor, blockId: string, highlightMs: number = BLOCK_HIGHLIGHT_MS): boolean {
  if (editor.isDestroyed) return false;
  try {
    const at = findBlockPosition(editor.state.doc, blockId);
    if (at === null) return false;
    const dom = editor.view.nodeDOM(at.pos);
    if (!(dom instanceof HTMLElement)) return false;
    dom.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    dom.setAttribute(BLOCK_HIGHLIGHT_ATTR, '');
    const previous = timers.get(dom);
    if (previous !== undefined) clearTimeout(previous);
    timers.set(dom, setTimeout(() => { dom.removeAttribute(BLOCK_HIGHLIGHT_ATTR); timers.delete(dom); }, highlightMs));
    return true;
  } catch {
    return false;
  }
}
