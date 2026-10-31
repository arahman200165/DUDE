import type { Extensions } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import type * as Y from 'yjs';
import { CONTENT_FIELD } from '@dude/savesphere-doc';
import { BlockId, type BlockIdOptions } from './block-id.js';
import { Wikilink } from './wikilink.js';
import { MathBlock } from './math.js';

export interface SaveSphereExtensionsOptions {
  /** Bind the editor to this document's `content` fragment. Omit for an unbound (read-only preview or test) editor. */
  document?: Y.Doc;
  blockId?: Partial<BlockIdOptions>;
}

/**
 * The SaveSphere editor extension set. With a document it is bound through Collaboration (so the StarterKit's own
 * undo/redo is off; Yjs provides it). Tables, tasks and code highlighting join at the editor milestone.
 */
export function createSaveSphereExtensions(options: SaveSphereExtensionsOptions = {}): Extensions {
  const extensions: Extensions = [
    StarterKit.configure(options.document ? { undoRedo: false } : {}),
    BlockId.configure(options.blockId ?? {}),
    Wikilink,
    MathBlock,
  ];
  if (options.document) extensions.push(Collaboration.configure({ document: options.document, field: CONTENT_FIELD }));
  return extensions;
}
