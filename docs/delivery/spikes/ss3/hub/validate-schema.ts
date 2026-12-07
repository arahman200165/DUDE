/** Validates a Y.Doc against the REAL editor schema (the Tiptap extension set of packages/savesphere-editor, run headless). */
import * as Y from 'yjs';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { createSaveSphereExtensions } from '../../../../../packages/savesphere-editor/src/extensions.ts';
import { CONTENT_FIELD } from '../../../../../packages/savesphere-doc/src/doc.ts';

const schema = getSchema(createSaveSphereExtensions());
export const SCHEMA_NODE_NAMES = Object.keys(schema.nodes);
export const SCHEMA_MARK_NAMES = Object.keys(schema.marks);

export function validateAgainstEditorSchema(doc: Y.Doc): { ok: true; nodes: number } | { ok: false; error: string } {
  try {
    const root = yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(CONTENT_FIELD), schema);
    root.check();
    return { ok: true, nodes: root.nodeSize };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message.slice(0, 300) : String(error) };
  }
}
