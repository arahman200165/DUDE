// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { createSaveSphereExtensions } from './extensions.js';
import { IMAGE_FILES_PER_GESTURE, clipboardHasText, imageFilesOf } from './image-files.js';

const editors: Editor[] = [];
afterEach(() => {
  while (editors.length) editors.pop()!.destroy();
  document.body.innerHTML = '';
});

const png = (name = 'shot.png'): File => new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' });
const text = (): File => new File(['hi'], 'a.txt', { type: 'text/plain' });

function make(handler: (files: readonly File[], at: number, source: string) => boolean, editable = true): Editor {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({ element, editable, content: '<p>Hello</p>', extensions: createSaveSphereExtensions({ imageFiles: { onFiles: handler } }) });
  editors.push(editor);
  return editor;
}

const paste = (editor: Editor, clipboardData: unknown): { handled: boolean; prevented: boolean } => {
  let prevented = false;
  const event = { clipboardData, preventDefault: () => (prevented = true) } as unknown as ClipboardEvent;
  const handled = editor.view.someProp('handlePaste', f => f(editor.view, event, editor.state.doc.slice(0, 0))) === true;
  return { handled, prevented };
};
const drop = (editor: Editor, dataTransfer: unknown): { handled: boolean; prevented: boolean } => {
  let prevented = false;
  const event = { dataTransfer, clientX: 1, clientY: 1, preventDefault: () => (prevented = true) } as unknown as DragEvent;
  const handled = editor.view.someProp('handleDrop', f => f(editor.view, event, editor.state.doc.slice(0, 0), false)) === true;
  return { handled, prevented };
};

describe('imageFilesOf', () => {
  it('keeps only image files, in order, and at most ten', () => {
    expect(imageFilesOf({ files: [text(), png('a.png'), png('b.png')] }).map(f => f.name)).toEqual(['a.png', 'b.png']);
    expect(imageFilesOf({ files: Array.from({ length: 25 }, (_, i) => png(`${i}.png`)) })).toHaveLength(IMAGE_FILES_PER_GESTURE);
    expect(imageFilesOf(null)).toEqual([]);
    expect(imageFilesOf({ files: null })).toEqual([]);
  });

  it('knows when the clipboard also carries text', () => {
    expect(clipboardHasText({ getData: () => '  ' })).toBe(false);
    expect(clipboardHasText({ getData: () => 'cells' })).toBe(true);
    expect(clipboardHasText(null)).toBe(false);
  });
});

describe('paste and drop of image files', () => {
  it('hands pasted images to the host with the caret and cancels the default', () => {
    const seen: Array<[string[], number, string]> = [];
    const editor = make((files, at, source) => (seen.push([files.map(f => f.name), at, source]), true));
    editor.commands.setTextSelection(3);
    const result = paste(editor, { files: [png('a.png')], getData: () => '' });
    expect(result).toEqual({ handled: true, prevented: true });
    expect(seen).toEqual([[['a.png'], 3, 'paste']]);
  });

  it('leaves a paste with text, a paste of non-images, and a host that declines to the browser', () => {
    const calls: number[] = [];
    const editor = make(() => (calls.push(1), false));
    expect(paste(editor, { files: [png()], getData: (type: string) => (type === 'text/plain' ? 'some cells' : '') })).toEqual({ handled: false, prevented: false });
    expect(paste(editor, { files: [text()], getData: () => '' })).toEqual({ handled: false, prevented: false });
    expect(paste(editor, { files: [png()], getData: () => '' })).toEqual({ handled: false, prevented: false });
    expect(calls).toHaveLength(1);
  });

  it('hands dropped images over with a position and ignores drops with no image', () => {
    const seen: string[] = [];
    const editor = make((files, _at, source) => (seen.push(`${source}:${files.length}`), true));
    expect(drop(editor, { files: [png(), png('b.png')] })).toEqual({ handled: true, prevented: true });
    expect(drop(editor, { files: [text()] }).handled).toBe(false);
    expect(seen).toEqual(['drop:2']);
  });

  it('does nothing in a read-only editor', () => {
    const calls: number[] = [];
    const editor = make(() => (calls.push(1), true), false);
    expect(paste(editor, { files: [png()], getData: () => '' }).handled).toBe(false);
    expect(drop(editor, { files: [png()] }).handled).toBe(false);
    expect(calls).toEqual([]);
  });
});
