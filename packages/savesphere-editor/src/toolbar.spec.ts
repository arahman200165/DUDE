import { describe, expect, it, vi } from 'vitest';
import type { EditorCommands, EditorToolbarState } from './commands.js';
import { TABLE_ITEMS, TOOLBAR_ITEMS, nextToolbarIndex, normalizeLinkHref, toolbarView } from './toolbar.js';

const state = (overrides: Partial<EditorToolbarState> = {}): EditorToolbarState => ({
  bold: false, italic: false, strike: false, code: false, link: false, heading: null, bulletList: false, orderedList: false, taskList: false, blockquote: false,
  codeBlock: false, mathBlock: false, table: false, canUndo: false, canRedo: false, ...overrides,
});

describe('toolbarView', () => {
  it('maps the editor state to pressed and available flags, with unique ids and labels', () => {
    const view = toolbarView(state({ bold: true, heading: 2, bulletList: true, canUndo: true }));
    const by = (id: string) => view.find((button) => button.item.id === id)!;
    expect(by('bold').pressed).toBe(true);
    expect(by('italic').pressed).toBe(false);
    expect(by('h2').pressed).toBe(true);
    expect(by('h1').pressed).toBe(false);
    expect(by('paragraph').pressed).toBe(false);
    expect(by('indent').available).toBe(true);
    expect(by('undo').available).toBe(true);
    expect(by('redo').available).toBe(false);
    expect(by('rule').pressed).toBeNull();
    expect(new Set(TOOLBAR_ITEMS.map((item) => item.id)).size).toBe(TOOLBAR_ITEMS.length);
    expect([...TOOLBAR_ITEMS, ...TABLE_ITEMS].every((item) => item.label !== '' && item.text !== '')).toBe(true);
  });

  it('shows the table controls only inside a table, and marks where a group starts', () => {
    expect(toolbarView(state()).some((button) => button.item.group === 'table')).toBe(false);
    const inTable = toolbarView(state({ table: true }));
    expect(inTable.filter((button) => button.item.group === 'table')).toHaveLength(TABLE_ITEMS.length);
    expect(inTable.find((button) => button.item.id === 'table')!.available).toBe(false);
    expect(inTable[0]!.groupStart).toBe(false);
    expect(inTable.find((button) => button.item.id === 'paragraph')!.groupStart).toBe(true);
    expect(inTable.find((button) => button.item.id === 'italic')!.groupStart).toBe(false);
  });

  it('runs the matching command', () => {
    const commands = new Proxy({}, { get: (_target, name) => vi.fn(() => name === 'toggleBold') }) as unknown as EditorCommands;
    expect(TOOLBAR_ITEMS.find((item) => item.id === 'bold')!.run(commands)).toBe(true);
    expect(TOOLBAR_ITEMS.find((item) => item.id === 'italic')!.run(commands)).toBe(false);
  });
});

describe('nextToolbarIndex', () => {
  it('moves along the toolbar with the arrow keys, wraps, and jumps with Home and End', () => {
    expect(nextToolbarIndex('ArrowRight', 0, 5)).toBe(1);
    expect(nextToolbarIndex('ArrowRight', 4, 5)).toBe(0);
    expect(nextToolbarIndex('ArrowLeft', 0, 5)).toBe(4);
    expect(nextToolbarIndex('Home', 3, 5)).toBe(0);
    expect(nextToolbarIndex('End', 1, 5)).toBe(4);
    expect(nextToolbarIndex('a', 1, 5)).toBeNull();
    expect(nextToolbarIndex('ArrowRight', 0, 0)).toBeNull();
  });
});

describe('normalizeLinkHref', () => {
  it('accepts web and mail targets, adds https to a bare host, and refuses other schemes', () => {
    expect(normalizeLinkHref(' https://example.com/a ')).toBe('https://example.com/a');
    expect(normalizeLinkHref('mailto:a@example.com')).toBe('mailto:a@example.com');
    expect(normalizeLinkHref('example.com/x')).toBe('https://example.com/x');
    expect(normalizeLinkHref('javascript:alert(1)')).toBeNull();
    expect(normalizeLinkHref('data:text/html,hi')).toBeNull();
    expect(normalizeLinkHref('   ')).toBeNull();
  });
});
