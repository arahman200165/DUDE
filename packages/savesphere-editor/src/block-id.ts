import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import type { Node as PMNode } from '@tiptap/pm/model';
import { BLOCK_ID_ATTR, BLOCK_ID_NODE_NAMES, randomBlockId, type BlockIdFactory } from '@dude-devtools/savesphere-doc';
import { ySyncPluginKey } from '@tiptap/y-tiptap';

export interface BlockIdOptions {
  /** Node names that carry an ID; defaults to the text blocks of `@dude-devtools/savesphere-doc`. */
  types: string[];
  generateId: BlockIdFactory;
}

const blockIdKey = new PluginKey('saveSphereBlockId');

/** Every ID-carrying node with its position, in document order. */
function blocksOf(doc: PMNode, types: ReadonlySet<string>): { node: PMNode; pos: number }[] {
  const found: { node: PMNode; pos: number }[] = [];
  doc.descendants((node, pos) => {
    if (types.has(node.type.name)) found.push({ node, pos });
    return true;
  });
  return found;
}

/**
 * Block IDs (PD-162). Assigned when a block is created without one; kept through edit, move and merge; a split gives
 * the second half a new ID because ProseMirror copies the attribute to it and the node that the old block's start
 * position maps to keeps the ID (a split in the middle keeps it on the first half; content pasted or entered at the very start
 * pushes the original block, and its ID, down); a paste that collides regenerates the pasted block's ID. Remote
 * (y-sync) transactions are never rewritten here: concurrent duplicates are repaired deterministically on open by
 * `repairDuplicateBlockIds` in `@dude-devtools/savesphere-doc`, so every replica converges on the same IDs.
 */
export const BlockId = Extension.create<BlockIdOptions>({
  name: 'blockId',

  addOptions() {
    return { types: [...BLOCK_ID_NODE_NAMES], generateId: randomBlockId };
  },

  addGlobalAttributes() {
    return [
      {
        types: this.options.types,
        attributes: {
          [BLOCK_ID_ATTR]: {
            default: null,
            keepOnSplit: true,
            parseHTML: element => element.getAttribute('data-block-id'),
            renderHTML: attributes => (attributes[BLOCK_ID_ATTR] ? { 'data-block-id': attributes[BLOCK_ID_ATTR] as string } : {}),
          },
        },
      },
    ];
  },

  addProseMirrorPlugins() {
    const types = new Set(this.options.types);
    const generateId = this.options.generateId;
    return [
      new Plugin({
        key: blockIdKey,
        appendTransaction: (transactions: readonly Transaction[], oldState, newState) => {
          if (!transactions.some(tr => tr.docChanged)) return null;
          if (transactions.some(tr => (tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined)?.isChangeOrigin)) return null;
          const blocks = blocksOf(newState.doc, types);
          // Where each old ID sits in the new document: the node that "is" the old block keeps its ID.
          const keepers = new Set<number>();
          const oldBlocks = blocksOf(oldState.doc, types);
          for (const old of oldBlocks) {
            const id = old.node.attrs[BLOCK_ID_ATTR] as string | null;
            if (!id) continue;
            let pos = old.pos;
            for (const tr of transactions) pos = tr.mapping.map(pos, 1);
            const here = newState.doc.nodeAt(pos);
            if (here && types.has(here.type.name) && here.attrs[BLOCK_ID_ATTR] === id) keepers.add(pos);
          }
          const used = new Set<string>();
          for (const block of blocks) {
            const id = block.node.attrs[BLOCK_ID_ATTR] as string | null;
            if (id && keepers.has(block.pos)) used.add(id);
          }
          const tr = newState.tr;
          let changed = false;
          for (const block of blocks) {
            const id = block.node.attrs[BLOCK_ID_ATTR] as string | null;
            if (id && keepers.has(block.pos)) continue;
            if (id && !used.has(id)) {
              used.add(id);
              continue;
            }
            let next = generateId();
            while (used.has(next)) next = generateId();
            used.add(next);
            tr.setNodeMarkup(block.pos, undefined, { ...block.node.attrs, [BLOCK_ID_ATTR]: next }, block.node.marks);
            changed = true;
          }
          return changed ? tr.setMeta('addToHistory', false) : null;
        },
      }),
    ];
  },
});
