import type { SingleCommands } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';

/**
 * Insert a block atom at the selection and leave the caret after it, so the next insert lands below it instead of replacing it. When nothing follows the atom, an empty
 * paragraph is added to hold the caret (an atom block is not a place to type).
 */
export function insertBlockAtom(commands: SingleCommands, content: { type: string; attrs: Record<string, unknown> }): boolean {
  if (!commands.insertContent(content)) return false;
  return commands.command(({ tr, state, dispatch }) => {
    const after = tr.selection.to;
    if (dispatch) {
      const $after = tr.doc.resolve(after);
      if ($after.nodeAfter === null && $after.parent.type.name === 'doc') tr.insert(after, state.schema.nodes.paragraph!.create());
      tr.setSelection(TextSelection.near(tr.doc.resolve(after), 1));
    }
    return true;
  });
}
