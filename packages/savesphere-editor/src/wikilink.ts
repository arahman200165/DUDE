import { InputRule, Node, mergeAttributes } from '@tiptap/core';
import { parseWikilinks } from '@dude-devtools/savesphere';
import { WIKILINK_NODE_NAME } from '@dude-devtools/savesphere-doc';

export interface WikilinkInput {
  /** The item the link points at, once it is known. A link typed as text has none until the Hub resolves it by title. */
  targetItemId?: string | null;
  /** The target title as typed; the Hub resolves a link with no `targetItemId` by it. */
  targetText?: string;
  /** One block inside the target item. */
  blockId?: string | null;
  /** The displayed text; defaults to `targetText`. */
  label?: string;
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    wikilink: {
      /** Insert a wikilink at the selection. Needs `targetItemId` or `targetText`. */
      insertWikilink: (input: WikilinkInput) => ReturnType;
    };
  }
}

/** `[[Title]]`, `[[Title|label]]`, `[[Title#^blockId]]` just typed: the closing `]]` is the trigger. */
const WIKILINK_TYPED = /\[\[(?:\\.|[^[\]\\\n])+\]\]$/;

/**
 * Inline `[[wikilink]]` node. It links to an item by ID (`targetItemId`, immutable across renames) or, typed as text, by
 * the title it was written with (`targetText`, resolved by the Hub), optionally to one block of that item (`blockId`), and
 * shows `label`. It is an atom, so its label is text for search but never edited in place.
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
      targetText: { default: null },
      blockId: { default: null },
      label: { default: '' },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'a[data-wikilink]',
        getAttrs: element => ({
          targetItemId: (element as HTMLElement).getAttribute('data-target-item-id') || null,
          targetText: (element as HTMLElement).getAttribute('data-target-text') || null,
          blockId: (element as HTMLElement).getAttribute('data-target-block-id'),
          label: (element as HTMLElement).textContent ?? '',
        }),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attrs = node.attrs as { targetItemId: string | null; targetText: string | null; blockId: string | null; label: string };
    return [
      'a',
      mergeAttributes(HTMLAttributes, {
        'data-wikilink': '',
        'data-target-item-id': attrs.targetItemId ?? '',
        ...(attrs.targetText ? { 'data-target-text': attrs.targetText } : {}),
        ...(attrs.blockId ? { 'data-target-block-id': attrs.blockId } : {}),
        class: 'wikilink',
      }),
      attrs.label,
    ];
  },

  addCommands() {
    return {
      insertWikilink:
        input =>
        ({ commands }) => {
          const targetItemId = input.targetItemId || null;
          const targetText = input.targetText?.trim() || null;
          if (!targetItemId && !targetText) return false;
          const label = input.label?.trim() || targetText || '';
          return commands.insertContent([
            { type: this.name, attrs: { targetItemId, targetText, blockId: input.blockId || null, label } },
          ]);
        },
    };
  },

  addInputRules() {
    const type = this.type;
    return [
      new InputRule({
        find: WIKILINK_TYPED,
        handler: ({ state, range, match }) => {
          const [token] = parseWikilinks(match[0]);
          // A malformed link (bad block ID, empty title) stays text.
          if (!token || token.start !== 0 || token.end !== match[0].length) return null;
          const node = type.create({ targetItemId: null, targetText: token.title, blockId: token.blockId ?? null, label: token.label ?? token.title });
          state.tr.replaceWith(range.from, range.to, node);
        },
      }),
    ];
  },
});
