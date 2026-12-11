import type { Editor } from '@tiptap/core';
import type { InkPaper } from '@dude-devtools/savesphere-doc';
import type { ImageInput } from './image.js';
import type { InkBlockAttrs } from './ink-block.js';
import type { WikilinkInput } from './wikilink.js';

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

/**
 * The editing commands a toolbar or a shortcut needs, so the host never touches Tiptap internals. Each one runs on the
 * focused editor and returns whether it did something (false when it does not apply at the selection, or the editor is
 * read-only or destroyed). They are bound to one editor and safe to call at any time.
 */
export interface EditorCommands {
  toggleBold(): boolean;
  toggleItalic(): boolean;
  toggleStrike(): boolean;
  toggleCode(): boolean;
  setParagraph(): boolean;
  toggleHeading(level: HeadingLevel): boolean;
  toggleBulletList(): boolean;
  toggleOrderedList(): boolean;
  toggleTaskList(): boolean;
  /** Nest the current list or task item under the one before it. */
  indentListItem(): boolean;
  outdentListItem(): boolean;
  toggleBlockquote(): boolean;
  toggleCodeBlock(language?: string): boolean;
  setCodeBlockLanguage(language: string | null): boolean;
  insertHorizontalRule(): boolean;
  /** Set a link on the selection (or the link under the caret). A scheme the editor refuses (for example `javascript:`) returns false. */
  setLink(href: string): boolean;
  unsetLink(): boolean;
  insertTable(rows?: number, columns?: number, withHeaderRow?: boolean): boolean;
  addRowBefore(): boolean;
  addRowAfter(): boolean;
  deleteRow(): boolean;
  addColumnBefore(): boolean;
  addColumnAfter(): boolean;
  deleteColumn(): boolean;
  toggleHeaderRow(): boolean;
  deleteTable(): boolean;
  toggleMathBlock(): boolean;
  insertWikilink(input: WikilinkInput): boolean;
  /** Insert an empty ink block (editor schema version 2). The strokes are written by the ink tools. */
  insertInkBlock(attrs?: InkBlockAttrs): boolean;
  /** Insert an image block that references an attachment by SHA-256. A malformed hash returns false. */
  insertImage(input: ImageInput): boolean;
  setInkBlockPaper(paper: InkPaper, blockId?: string): boolean;
  setInkBlockHeight(height: number, blockId?: string): boolean;
  /** Insert an empty ink block (same paper and height) after the ink block with this block ID, or the selected one ("Continue in a new ink block"). */
  insertInkBlockAfter(blockId?: string): boolean;
  undo(): boolean;
  redo(): boolean;
}

/** What is active at the selection: the toolbar's pressed and enabled state. */
export interface EditorToolbarState {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: boolean;
  /** The heading level at the selection, or null. */
  heading: HeadingLevel | null;
  bulletList: boolean;
  orderedList: boolean;
  taskList: boolean;
  blockquote: boolean;
  codeBlock: boolean;
  mathBlock: boolean;
  table: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

const HEADING_LEVELS: readonly HeadingLevel[] = [1, 2, 3, 4, 5, 6];

export function createEditorCommands(editor: Editor): EditorCommands {
  const run = (build: (chain: ReturnType<Editor['chain']>) => ReturnType<Editor['chain']>): boolean => {
    if (editor.isDestroyed || !editor.isEditable) return false;
    return build(editor.chain().focus()).run();
  };
  return {
    toggleBold: () => run(c => c.toggleBold()),
    toggleItalic: () => run(c => c.toggleItalic()),
    toggleStrike: () => run(c => c.toggleStrike()),
    toggleCode: () => run(c => c.toggleCode()),
    setParagraph: () => run(c => c.setParagraph()),
    toggleHeading: level => HEADING_LEVELS.includes(level) && run(c => c.toggleHeading({ level })),
    toggleBulletList: () => run(c => c.toggleBulletList()),
    toggleOrderedList: () => run(c => c.toggleOrderedList()),
    toggleTaskList: () => run(c => c.toggleTaskList()),
    indentListItem: () => run(c => (editor.isActive('taskItem') ? c.sinkListItem('taskItem') : c.sinkListItem('listItem'))),
    outdentListItem: () => run(c => (editor.isActive('taskItem') ? c.liftListItem('taskItem') : c.liftListItem('listItem'))),
    toggleBlockquote: () => run(c => c.toggleBlockquote()),
    toggleCodeBlock: language => run(c => c.toggleCodeBlock(language ? { language } : undefined)),
    setCodeBlockLanguage: language => editor.isActive('codeBlock') && run(c => c.updateAttributes('codeBlock', { language })),
    insertHorizontalRule: () => run(c => c.setHorizontalRule()),
    setLink: href => run(c => c.extendMarkRange('link').setLink({ href })),
    unsetLink: () => run(c => c.extendMarkRange('link').unsetLink()),
    insertTable: (rows = 3, columns = 3, withHeaderRow = true) => run(c => c.insertTable({ rows, cols: columns, withHeaderRow })),
    addRowBefore: () => run(c => c.addRowBefore()),
    addRowAfter: () => run(c => c.addRowAfter()),
    deleteRow: () => run(c => c.deleteRow()),
    addColumnBefore: () => run(c => c.addColumnBefore()),
    addColumnAfter: () => run(c => c.addColumnAfter()),
    deleteColumn: () => run(c => c.deleteColumn()),
    toggleHeaderRow: () => run(c => c.toggleHeaderRow()),
    deleteTable: () => run(c => c.deleteTable()),
    toggleMathBlock: () => run(c => c.toggleMathBlock()),
    insertWikilink: input => run(c => c.insertWikilink(input)),
    insertInkBlock: attrs => run(c => c.insertInkBlock(attrs)),
    insertImage: input => run(c => c.insertImage(input)),
    setInkBlockPaper: (paper, blockId) => run(c => c.setInkBlockPaper(paper, blockId)),
    setInkBlockHeight: (height, blockId) => run(c => c.setInkBlockHeight(height, blockId)),
    insertInkBlockAfter: blockId => run(c => c.insertInkBlockAfter(blockId)),
    // Bound to a document, undo and redo come from the Collaboration extension (Yjs undo manager); unbound, from the StarterKit.
    undo: () => run(c => c.undo()),
    redo: () => run(c => c.redo()),
  };
}

export function readToolbarState(editor: Editor): EditorToolbarState {
  const heading = HEADING_LEVELS.find(level => editor.isActive('heading', { level })) ?? null;
  return {
    bold: editor.isActive('bold'),
    italic: editor.isActive('italic'),
    strike: editor.isActive('strike'),
    code: editor.isActive('code'),
    link: editor.isActive('link'),
    heading,
    bulletList: editor.isActive('bulletList'),
    orderedList: editor.isActive('orderedList'),
    taskList: editor.isActive('taskList'),
    blockquote: editor.isActive('blockquote'),
    codeBlock: editor.isActive('codeBlock'),
    mathBlock: editor.isActive('mathBlock'),
    table: editor.isActive('table'),
    canUndo: editor.can().undo(),
    canRedo: editor.can().redo(),
  };
}
