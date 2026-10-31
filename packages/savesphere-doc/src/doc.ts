import * as Y from 'yjs';

/** Name of the shared Y.XmlFragment holding the rich note body (the y-prosemirror / @tiptap/y-tiptap default field name). */
export const CONTENT_FIELD = 'content';
/** Name of the Y.Map for non-body document metadata. Item title and tags are item metadata, not part of the document. */
export const META_FIELD = 'meta';
/** The attribute that carries a block ID on a block element (a ProseMirror node attr `blockId`). */
export const BLOCK_ID_ATTR = 'blockId';
/**
 * Node names that carry a block ID: the text blocks. Containers (lists, items, quotes, tables) never carry one, because
 * a passage and a citation always point at the text block that holds the words.
 */
export const BLOCK_ID_NODE_NAMES: readonly string[] = ['paragraph', 'heading', 'codeBlock', 'mathBlock'];
/** Inline node name for a wikilink (attrs `targetItemId`, `blockId`, `label`). */
export const WIKILINK_NODE_NAME = 'wikilink';

export type YNodeChild = Y.XmlElement | Y.XmlText | Y.XmlHook;
export type YContainer = Y.XmlFragment | Y.XmlElement;

/** A new, empty rich-note document. */
export function createNoteDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.getXmlFragment(CONTENT_FIELD);
  return doc;
}

export function contentFragment(doc: Y.Doc): Y.XmlFragment {
  return doc.getXmlFragment(CONTENT_FIELD);
}

export function isElement(node: unknown): node is Y.XmlElement {
  return node instanceof Y.XmlElement;
}

export function isText(node: unknown): node is Y.XmlText {
  return node instanceof Y.XmlText;
}

export function isBlockIdNode(node: unknown): boolean {
  return isElement(node) && BLOCK_ID_NODE_NAMES.includes(node.nodeName);
}

export function blockIdOf(node: Y.XmlElement): string | undefined {
  const value = node.getAttribute(BLOCK_ID_ATTR);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The plain text of a Y.XmlText, without the formatting markup `toString()` adds. */
export function plainTextOf(text: Y.XmlText): string {
  let out = '';
  for (const op of text.toDelta() as { insert?: unknown }[]) if (typeof op.insert === 'string') out += op.insert;
  return out;
}

export interface WalkedBlock {
  element: Y.XmlElement;
  /** Zero-based position among the block-ID nodes in document order. */
  index: number;
  /** Names of the ancestor elements, outermost first. */
  ancestors: string[];
}

/** Every block-ID node in document order. */
export function collectBlocks(fragment: Y.XmlFragment): WalkedBlock[] {
  const blocks: WalkedBlock[] = [];
  const ancestors: string[] = [];
  const visit = (container: YContainer): void => {
    container.forEach((child: YNodeChild) => {
      if (!isElement(child)) return;
      if (isBlockIdNode(child)) blocks.push({ element: child, index: blocks.length, ancestors: [...ancestors] });
      ancestors.push(child.nodeName);
      visit(child);
      ancestors.pop();
    });
  };
  visit(fragment);
  return blocks;
}
