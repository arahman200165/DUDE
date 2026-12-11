// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import { BLOCK_ID_ATTR, createNoteDoc } from '@dude-devtools/savesphere-doc';
import { BRIDGE_PROTOCOL_VERSION, type ToEditorMessage, type ToNativeMessage, parseToNative } from './bridge.js';
import { createEditorCommands } from './commands.js';
import { createEditorHost } from './editor-host.js';
import { createSaveSphereExtensions } from './extensions.js';
import { BLOCK_HIGHLIGHT_ATTR, findBlockPosition, revealBlock } from './reveal-block.js';

const editors: Editor[] = [];
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

function makeEditor(doc: Y.Doc): Editor {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({ element, extensions: createSaveSphereExtensions({ document: doc }) });
  editors.push(editor);
  return editor;
}

afterEach(() => {
  vi.useRealTimers();
  while (editors.length) editors.pop()!.destroy();
  document.body.innerHTML = '';
});

const SHA = 'b'.repeat(64);

async function noteWithInk(): Promise<{ editor: Editor; inkId: string; imageId: string; paragraphId: string }> {
  const editor = makeEditor(createNoteDoc());
  editor.commands.setContent('<p>Intro</p>');
  await tick();
  const commands = createEditorCommands(editor);
  commands.insertInkBlock();
  commands.insertImage({ sha256: SHA });
  await tick();
  const ids: Record<string, string> = {};
  editor.state.doc.descendants(node => { ids[node.type.name] ??= node.attrs[BLOCK_ID_ATTR] as string; return true; });
  return { editor, inkId: ids.inkBlock!, imageId: ids.image!, paragraphId: ids.paragraph! };
}

describe('findBlockPosition', () => {
  it('finds a text block, an inkBlock and an image by block ID, and nothing for an unknown or empty ID', async () => {
    const { editor, inkId, imageId, paragraphId } = await noteWithInk();
    expect(findBlockPosition(editor.state.doc, paragraphId)?.nodeName).toBe('paragraph');
    expect(findBlockPosition(editor.state.doc, inkId)?.nodeName).toBe('inkBlock');
    expect(findBlockPosition(editor.state.doc, imageId)?.nodeName).toBe('image');
    expect(findBlockPosition(editor.state.doc, 'no-such-block')).toBeNull();
    expect(findBlockPosition(editor.state.doc, '')).toBeNull();
  });
});

describe('revealBlock', () => {
  it('scrolls to an ink block and an image and marks each for a moment, then clears the mark', async () => {
    const { editor, inkId, imageId } = await noteWithInk();
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function scroll(this: Element): void { scrolled.push(this); };
    vi.useFakeTimers();
    expect(revealBlock(editor, inkId, 500)).toBe(true);
    const ink = editor.view.dom.querySelector('[data-ink-block]')!;
    expect(scrolled).toEqual([ink]);
    expect(ink.hasAttribute(BLOCK_HIGHLIGHT_ATTR)).toBe(true);
    expect(revealBlock(editor, imageId, 500)).toBe(true);
    const image = editor.view.dom.querySelector('figure[data-image]')!;
    expect(scrolled[1]).toBe(image);
    expect(image.hasAttribute(BLOCK_HIGHLIGHT_ATTR)).toBe(true);
    vi.advanceTimersByTime(501);
    expect(ink.hasAttribute(BLOCK_HIGHLIGHT_ATTR)).toBe(false);
    expect(image.hasAttribute(BLOCK_HIGHLIGHT_ATTR)).toBe(false);
  });

  it('does nothing and reports false for a block the note does not have, or a destroyed editor', async () => {
    const { editor, inkId } = await noteWithInk();
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    expect(revealBlock(editor, 'gone')).toBe(false);
    expect(scroll).not.toHaveBeenCalled();
    expect(editor.view.dom.querySelector(`[${BLOCK_HIGHLIGHT_ATTR}]`)).toBeNull();
    editor.destroy();
    expect(revealBlock(editor, inkId)).toBe(false);
  });
});

describe('the scroll-to-block bridge message', () => {
  const frame = (message: ToEditorMessage): string => JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, ...message });

  it('reveals an ink block of the open note, and a block it does not have is ignored without an error frame', async () => {
    const element = document.createElement('div');
    document.body.appendChild(element);
    const posted: ToNativeMessage[] = [];
    const host = createEditorHost({ element, post: raw => { const parsed = parseToNative(raw); if (parsed.ok) posted.push(parsed.message); } });
    try {
      host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' }));
      host.receive(frame({ type: 'ink-command', command: 'insert-block' }));
      await tick();
      let blockId = '';
      host.editor()!.state.doc.descendants(node => { if (node.type.name === 'inkBlock') blockId = node.attrs[BLOCK_ID_ATTR] as string; return true; });
      expect(blockId).not.toBe('');
      Element.prototype.scrollIntoView = vi.fn();
      host.receive(frame({ type: 'scroll-to-block', blockId: 'missing' }));
      expect(element.querySelector(`[${BLOCK_HIGHLIGHT_ATTR}]`)).toBeNull();
      host.receive(frame({ type: 'scroll-to-block', blockId }));
      expect(element.querySelector('[data-ink-block]')!.hasAttribute(BLOCK_HIGHLIGHT_ATTR)).toBe(true);
      expect(posted.filter(m => m.type === 'error')).toEqual([]);
    } finally {
      host.destroy();
    }
  });
});
