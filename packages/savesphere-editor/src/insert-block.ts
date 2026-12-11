import type { SingleCommands } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { BLOCK_ID_ATTR, randomBlockId } from '@dude-devtools/savesphere-doc';

/**
 * Insert a block atom at the selection and leave the caret after it, so the next insert lands below it instead of replacing it. When nothing follows the atom, an empty
 * paragraph is added to hold the caret (an atom block is not a place to type).
 *
 * Both blocks are created WITH a block ID. A block that arrives without one is given an ID by a follow-up transaction that is kept out of the history, and Yjs then leaves the
 * whole change out of the undo stack: an insertion with its ID in the same transaction is one undoable step.
 */
export function insertBlockAtom(commands: SingleCommands, content: { type: string; attrs: Record<string, unknown> }): boolean {
  if (!commands.insertContent({ type: content.type, attrs: { [BLOCK_ID_ATTR]: randomBlockId(), ...content.attrs } })) return false;
  return commands.command(({ tr, state, dispatch }) => {
    const after = tr.selection.to;
    if (dispatch) {
      const $after = tr.doc.resolve(after);
      if ($after.nodeAfter === null && $after.parent.type.name === 'doc') tr.insert(after, state.schema.nodes.paragraph!.create({ [BLOCK_ID_ATTR]: randomBlockId() }));
      tr.setSelection(TextSelection.near(tr.doc.resolve(after), 1));
    }
    return true;
  });
}
