import { Node, mergeAttributes } from '@tiptap/core';
import { WIKILINK_NODE_NAME } from '@dude/savesphere-doc';

/**
 * Inline `[[wikilink]]` node. It links to an item by ID (`targetItemId`, immutable across renames), optionally to one
 * block of that item (`blockId`), and shows `label`. It is an atom, so its label is text for search but never edited in place.
 */
export const Wikilink = Node.create({
  name: WIKILINK_NODE_NAME,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      targetItemId: { default: null },
      blockId: { default: null },
      label: { default: '' },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'a[data-wikilink]',
        getAttrs: element => ({
          targetItemId: (element as HTMLElement).getAttribute('data-target-item-id'),
          blockId: (element as HTMLElement).getAttribute('data-target-block-id'),
          label: (element as HTMLElement).textContent ?? '',
        }),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attrs = node.attrs as { targetItemId: string | null; blockId: string | null; label: string };
    return [
      'a',
      mergeAttributes(HTMLAttributes, {
        'data-wikilink': '',
        'data-target-item-id': attrs.targetItemId ?? '',
        ...(attrs.blockId ? { 'data-target-block-id': attrs.blockId } : {}),
        class: 'wikilink',
      }),
      attrs.label,
    ];
  },
});
