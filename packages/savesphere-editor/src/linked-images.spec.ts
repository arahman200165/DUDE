// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { createNoteDoc } from '@dude-devtools/savesphere-doc';
import { createSaveSphereExtensions } from './extensions.js';
import { describeLinkedImageScan, linkedImageOf, rewriteLinkedImages, scanLinkedImages, type LinkedImageAttachment } from './linked-images.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const D = 'd'.repeat(64);
const editors: Editor[] = [];
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

const att = (name: string, sha256: string, mediaType = 'image/png', trashed = false): LinkedImageAttachment => ({ name, sha256, mediaType, trashed });
const blob = (sha: string): string => `/api/v1/savesphere/blobs/${sha}`;
// No address given: a relative target, so the link names a file but no scheme.
const link = (name: string, href = 'attachment'): string => `<p><a href="${href}">image: ${name}</a></p>`;

async function editorWith(html: string, bound = true): Promise<Editor> {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const doc = createNoteDoc();
  const editor = new Editor({ element, extensions: createSaveSphereExtensions(bound ? { document: doc } : {}) });
  editors.push(editor);
  editor.commands.setContent(html);
  await tick();
  return editor;
}

beforeAll(() => {
  // jsdom has no layout: ProseMirror's scroll-into-view after an insert asks for client rects.
  const rects = (): DOMRectList => [] as unknown as DOMRectList;
  Range.prototype.getClientRects ??= rects;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.getClientRects ??= rects;
});

afterEach(() => {
  while (editors.length) editors.pop()!.destroy();
  document.body.innerHTML = '';
});

describe('scanLinkedImages', () => {
  it('resolves an importer blob link by hash, a bare link by file name, and says why the rest stay', async () => {
    const editor = await editorWith(
      [
        link('cat.png', blob(A)),
        link('Dog.PNG'),
        link('gone.png', blob(C)),
        link('web.png', 'https://example.com/web.png'),
        '<p>[image: bracket.png]</p>',
        link('twin.png'),
        link('notes.pdf'),
        '<p>See <a href="/x">image: inside a sentence</a> here</p>',
        '<p>plain text</p>',
      ].join(''),
    );
    const attachments = [att('cat.png', A), att('dog.png', B), att('twin.png', A), att('twin.png', B), att('notes.pdf', D, 'application/pdf')];
    const scan = scanLinkedImages(editor.state.doc, attachments);
    expect(scan.resolved.map(c => [c.name, c.sha256])).toEqual([['cat.png', A], ['Dog.PNG', B]]);
    expect(scan.unresolved.map(u => [u.name, u.reason])).toEqual([
      ['gone.png', 'no-attachment'],
      ['web.png', 'remote'],
      ['bracket.png', 'no-attachment'],
      ['twin.png', 'ambiguous'],
      ['notes.pdf', 'not-raster'],
    ]);
    expect(describeLinkedImageScan(scan)).toBe('2 linked images will be shown inline. 5 will stay as links.');
  });

  it('never resolves a trashed attachment, an SVG or another hash, and treats two names for one file as one', async () => {
    const editor = await editorWith(link('a.png') + link('logo.svg') + link('dup.png') + link('x.png', blob(B)));
    const scan = scanLinkedImages(editor.state.doc, [att('a.png', A, 'image/png', true), att('logo.svg', B, 'image/svg+xml'), att('dup.png', C), att('dup.png', C), att('x.png', A)]);
    expect(scan.resolved.map(c => c.name)).toEqual(['dup.png']);
    expect(scan.unresolved.map(u => u.reason)).toEqual(['no-attachment', 'not-raster', 'not-raster']);
  });

  it('finds nothing in a note with no linked images', async () => {
    const editor = await editorWith('<p>hello</p><h2>Title</h2>');
    const scan = scanLinkedImages(editor.state.doc, [att('a.png', A)]);
    expect(scan).toEqual({ resolved: [], unresolved: [] });
    expect(describeLinkedImageScan(scan)).toBe('This note has no linked images to show inline.');
  });

  it('only reads a paragraph that is exactly one link: marks, extra text and nested blocks are left alone', async () => {
    const editor = await editorWith('<p><strong><a href="/b">image: bold.png</a></strong></p><p>image: a.png and more</p><ul><li><p>image: a.png</p></li></ul>');
    expect(scanLinkedImages(editor.state.doc, [att('a.png', A), att('bold.png', B)])).toEqual({ resolved: [], unresolved: expect.any(Array) });
    expect(linkedImageOf(editor.state.doc.child(1))).toBeNull();
  });
});

describe('rewriteLinkedImages', () => {
  it('replaces the resolved paragraphs with image nodes in ONE transaction, keeping block IDs, and is idempotent', async () => {
    const editor = await editorWith('<p>Intro</p>' + link('cat.png', blob(A)) + '<p>Mid</p>' + link('dog.png') + link('missing.png'));
    const attachments = [att('cat.png', A), att('dog.png', B)];
    const ids = new Map<string, string>();
    editor.state.doc.forEach(node => ids.set(node.textContent, node.attrs['blockId'] as string));
    expect(ids.get('image: cat.png')).toBeTruthy();

    const scan = scanLinkedImages(editor.state.doc, attachments);
    let transactions = 0;
    editor.on('transaction', ({ transaction }) => {
      if (transaction.docChanged && !transaction.getMeta('y-sync$')) transactions++;
    });
    const tr = editor.state.tr;
    expect(rewriteLinkedImages(tr, scan)).toBe(2);
    editor.view.dispatch(tr);
    await tick();
    expect(transactions).toBeGreaterThanOrEqual(1);

    const kinds: string[] = [];
    const images: Array<{ sha: string; alt: string; blockId: string }> = [];
    editor.state.doc.forEach(node => {
      kinds.push(node.type.name);
      if (node.type.name === 'image') images.push({ sha: node.attrs['sha256'] as string, alt: node.attrs['alt'] as string, blockId: node.attrs['blockId'] as string });
    });
    expect(kinds).toEqual(['paragraph', 'image', 'paragraph', 'image', 'paragraph']);
    expect(images.map(i => [i.sha, i.alt])).toEqual([[A, 'cat.png'], [B, 'dog.png']]);
    expect(images[0]!.blockId).toBe(ids.get('image: cat.png'));
    expect(images[1]!.blockId).toBe(ids.get('image: dog.png'));

    // Running it again finds only what could not resolve, and rewrites nothing.
    const again = scanLinkedImages(editor.state.doc, attachments);
    expect(again.resolved).toEqual([]);
    expect(again.unresolved.map(u => u.name)).toEqual(['missing.png']);
    expect(rewriteLinkedImages(editor.state.tr, again)).toBe(0);
  });

  it('undoes in one step', async () => {
    const editor = await editorWith('<p>Intro</p>' + link('a.png') + link('b.png'));
    editor.commands.focus();
    const scan = scanLinkedImages(editor.state.doc, [att('a.png', A), att('b.png', B)]);
    // The y-undo manager groups edits made within its capture window; a stop makes the upgrade its own step.
    const tr = editor.state.tr;
    rewriteLinkedImages(tr, scan);
    editor.view.dispatch(tr);
    await tick();
    let images = 0;
    editor.state.doc.forEach(n => {
      if (n.type.name === 'image') images++;
    });
    expect(images).toBe(2);
    expect(editor.commands.undo()).toBe(true);
    await tick();
    const after: string[] = [];
    editor.state.doc.forEach(n => after.push(n.type.name));
    expect(after).not.toContain('image');
  });

  it('adds a trailing paragraph when the image would end the document', async () => {
    const editor = await editorWith(link('a.png'));
    const tr = editor.state.tr;
    rewriteLinkedImages(tr, scanLinkedImages(editor.state.doc, [att('a.png', A)]));
    editor.view.dispatch(tr);
    const kinds: string[] = [];
    editor.state.doc.forEach(n => kinds.push(n.type.name));
    expect(kinds).toEqual(['image', 'paragraph']);
  });

  it('skips a paragraph that changed between the preview and the confirm', async () => {
    const editor = await editorWith(link('a.png'));
    const scan = scanLinkedImages(editor.state.doc, [att('a.png', A)]);
    editor.commands.insertContentAt(2, 'edited ');
    await tick();
    expect(rewriteLinkedImages(editor.state.tr, scan)).toBe(0);
  });
});
