import type { EditorCommands, EditorToolbarState } from './commands.js';

export type ToolbarGroup = 'inline' | 'block' | 'list' | 'insert' | 'table' | 'history';

/** How the visible label is drawn (the accessible name is always `label`). */
export type ToolbarEmphasis = 'bold' | 'italic' | 'strike' | 'mono';

export interface ToolbarItem {
  readonly id: string;
  /** The accessible name and tooltip. */
  readonly label: string;
  /** The short visible text. */
  readonly text: string;
  readonly group: ToolbarGroup;
  readonly emphasis?: ToolbarEmphasis;
  /** Present for a toggle: the button's `aria-pressed`. Absent for a plain action. */
  readonly pressed?: (state: EditorToolbarState) => boolean;
  /** Absent means always available (an action that does not apply at the selection is a no-op, as `EditorCommands` documents). */
  readonly available?: (state: EditorToolbarState) => boolean;
  readonly run: (commands: EditorCommands) => boolean;
}

/** The dense toolbar of the rich-text set (PD-163): marks, blocks, lists, inserts, history. Link is handled by the editor (it needs a URL). */
export const TOOLBAR_ITEMS: readonly ToolbarItem[] = [
  { id: 'bold', label: 'Bold', text: 'B', group: 'inline', emphasis: 'bold', pressed: (s) => s.bold, run: (c) => c.toggleBold() },
  { id: 'italic', label: 'Italic', text: 'I', group: 'inline', emphasis: 'italic', pressed: (s) => s.italic, run: (c) => c.toggleItalic() },
  { id: 'strike', label: 'Strikethrough', text: 'S', group: 'inline', emphasis: 'strike', pressed: (s) => s.strike, run: (c) => c.toggleStrike() },
  { id: 'code', label: 'Inline code', text: 'Code', group: 'inline', emphasis: 'mono', pressed: (s) => s.code, run: (c) => c.toggleCode() },
  { id: 'paragraph', label: 'Paragraph', text: 'P', group: 'block', pressed: (s) => s.heading === null && !s.bulletList && !s.orderedList && !s.taskList && !s.blockquote && !s.codeBlock && !s.mathBlock && !s.table, run: (c) => c.setParagraph() },
  { id: 'h1', label: 'Heading 1', text: 'H1', group: 'block', pressed: (s) => s.heading === 1, run: (c) => c.toggleHeading(1) },
  { id: 'h2', label: 'Heading 2', text: 'H2', group: 'block', pressed: (s) => s.heading === 2, run: (c) => c.toggleHeading(2) },
  { id: 'h3', label: 'Heading 3', text: 'H3', group: 'block', pressed: (s) => s.heading === 3, run: (c) => c.toggleHeading(3) },
  { id: 'quote', label: 'Quote', text: 'Quote', group: 'block', pressed: (s) => s.blockquote, run: (c) => c.toggleBlockquote() },
  { id: 'code-block', label: 'Code block', text: 'Block', group: 'block', emphasis: 'mono', pressed: (s) => s.codeBlock, run: (c) => c.toggleCodeBlock() },
  { id: 'math', label: 'Math block (LaTeX)', text: 'Math', group: 'block', pressed: (s) => s.mathBlock, run: (c) => c.toggleMathBlock() },
  { id: 'bullets', label: 'Bulleted list', text: 'Bullets', group: 'list', pressed: (s) => s.bulletList, run: (c) => c.toggleBulletList() },
  { id: 'numbers', label: 'Numbered list', text: 'Numbers', group: 'list', pressed: (s) => s.orderedList, run: (c) => c.toggleOrderedList() },
  { id: 'tasks', label: 'Task list', text: 'Tasks', group: 'list', pressed: (s) => s.taskList, run: (c) => c.toggleTaskList() },
  { id: 'indent', label: 'Indent list item', text: 'Indent', group: 'list', available: (s) => s.bulletList || s.orderedList || s.taskList, run: (c) => c.indentListItem() },
  { id: 'outdent', label: 'Outdent list item', text: 'Outdent', group: 'list', available: (s) => s.bulletList || s.orderedList || s.taskList, run: (c) => c.outdentListItem() },
  { id: 'rule', label: 'Horizontal rule', text: 'Rule', group: 'insert', run: (c) => c.insertHorizontalRule() },
  { id: 'table', label: 'Insert table', text: 'Table', group: 'insert', available: (s) => !s.table, run: (c) => c.insertTable() },
  { id: 'ink-block', label: 'Insert ink block (handwriting and drawing)', text: 'Ink', group: 'insert', run: (c) => c.insertInkBlock() },
  { id: 'undo', label: 'Undo', text: 'Undo', group: 'history', available: (s) => s.canUndo, run: (c) => c.undo() },
  { id: 'redo', label: 'Redo', text: 'Redo', group: 'history', available: (s) => s.canRedo, run: (c) => c.redo() },
];

/** Shown only while the selection is inside a table. */
export const TABLE_ITEMS: readonly ToolbarItem[] = [
  { id: 'row-before', label: 'Add row above', text: 'Row +up', group: 'table', run: (c) => c.addRowBefore() },
  { id: 'row-after', label: 'Add row below', text: 'Row +down', group: 'table', run: (c) => c.addRowAfter() },
  { id: 'row-delete', label: 'Delete row', text: 'Row -', group: 'table', run: (c) => c.deleteRow() },
  { id: 'col-before', label: 'Add column before', text: 'Col +left', group: 'table', run: (c) => c.addColumnBefore() },
  { id: 'col-after', label: 'Add column after', text: 'Col +right', group: 'table', run: (c) => c.addColumnAfter() },
  { id: 'col-delete', label: 'Delete column', text: 'Col -', group: 'table', run: (c) => c.deleteColumn() },
  { id: 'header-row', label: 'Toggle header row', text: 'Header', group: 'table', run: (c) => c.toggleHeaderRow() },
  { id: 'table-delete', label: 'Delete table', text: 'Delete table', group: 'table', run: (c) => c.deleteTable() },
];

export interface ToolbarButtonView {
  readonly item: ToolbarItem;
  /** `aria-pressed`: null for a plain action (the attribute is omitted). */
  readonly pressed: boolean | null;
  readonly available: boolean;
  /** True at the first button of a group after the first, so the toolbar can draw a separator. */
  readonly groupStart: boolean;
}

/** The buttons for the current selection, in order: the fixed set, then the table controls while inside a table. */
export function toolbarView(state: EditorToolbarState): readonly ToolbarButtonView[] {
  const items = state.table ? [...TOOLBAR_ITEMS, ...TABLE_ITEMS] : TOOLBAR_ITEMS;
  return items.map((item, index) => ({
    item,
    pressed: item.pressed ? item.pressed(state) : null,
    available: item.available ? item.available(state) : true,
    groupStart: index > 0 && items[index - 1]!.group !== item.group,
  }));
}

/** The index to focus when an arrow, Home or End key moves along a toolbar of `count` buttons from `from` (roving focus, wrapping at the ends). */
export function nextToolbarIndex(key: string, from: number, count: number): number | null {
  if (count === 0) return null;
  switch (key) {
    case 'ArrowRight':
      return (from + 1) % count;
    case 'ArrowLeft':
      return (from - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/** Link targets the editor accepts (the extension refuses other schemes, such as `javascript:`, and so do we, before it gets that far). */
export function normalizeLinkHref(input: string): string | null {
  const value = input.trim();
  if (value === '') return null;
  if (/^(https?:|mailto:)/i.test(value)) return value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  return `https://${value}`;
}
