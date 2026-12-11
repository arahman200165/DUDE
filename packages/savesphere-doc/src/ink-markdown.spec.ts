import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { mergeText3 } from '@dude-devtools/sync';
import { blockIdOf, contentFragment, createNoteDoc, inkMapName } from './doc.js';
import { collectOrphanedInk, inkSidecarsOf, inkSidecarsOfState } from './ink.js';
import { noteToMarkdown } from './markdown.js';
import { applyMarkdownEdit } from './markdown-apply.js';
import { docToIR, markdownToDoc, markdownToIR } from './markdown-to-doc.js';
import { addInk, imageNode, inkBlockNode, paragraph, penStroke } from './__fixtures__/note-builder.js';

const SHA = 'b'.repeat(64);
const strokeKeys = (doc: Y.Doc, id: string): string[] => [...doc.getMap(inkMapName(id)).keys()].sort();
const topIds = (doc: Y.Doc): string[] => contentFragment(doc).toArray().map((n) => (n instanceof Y.XmlElement ? (blockIdOf(n) ?? n.nodeName) : '?'));

function hybrid(): Y.Doc {
  const doc = createNoteDoc();
  contentFragment(doc).insert(0, [paragraph('Intro text', 'p1'), inkBlockNode('ink1', 300, 'ruled'), paragraph('Between', 'p2'), imageNode('img1', SHA, 'A [chart]', 480), paragraph('Outro', 'p3')]);
  addInk(doc, 'ink1', [penStroke('s1'), penStroke('s2', 10, 50, 12, '#00aa00')]);
  addInk(doc, 'img1', [penStroke('o1', 20, 20, 8, '#ff0000')]);
  return doc;
}
const copyOf = (doc: Y.Doc): Y.Doc => {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
};
const state = (doc: Y.Doc): string => Buffer.from(Y.encodeStateAsUpdate(doc)).toString('hex');

describe('Markdown export of ink blocks and images', () => {
  it('writes one line per atom with the block-ID suffix', () => {
    expect(noteToMarkdown(hybrid())).toBe([
      'Intro text ^p1',
      '![ink](item.ink/ink1.svg) ^ink1',
      'Between ^p2',
      `![A \\[chart\\]](/api/v1/savesphere/blobs/${SHA}) ^img1`,
      'Outro ^p3',
      '',
    ].join('\n\n').replace(/\n\n$/, '\n'));
  });

  it('takes the sidecar directory and the image link from the options', () => {
    const md = noteToMarkdown(hybrid(), { inkSidecarDir: 'My note [ab12cd34].ink', imageHref: (sha) => `../originals/${sha.slice(0, 4)}.png` });
    expect(md).toContain('![ink](My%20note%20[ab12cd34].ink/ink1.svg) ^ink1');
    expect(md).toContain('![A \\[chart\\]](../originals/bbbb.png) ^img1');
  });

  it('renders an SVG sidecar per ink block and per image overlay, with the stored colour and auto as black', () => {
    const sidecars = inkSidecarsOf(hybrid());
    expect(sidecars.map((s) => [s.blockId, s.kind, s.fileName])).toEqual([['ink1', 'ink-block', 'ink1.svg'], ['img1', 'image-overlay', 'img1.svg']]);
    const ink = sidecars[0]!.svg;
    expect(ink.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(ink).toContain('fill="#000000"');
    expect(ink).toContain('fill="#00aa00"');
    expect(ink).not.toContain('currentColor');
    expect(ink).toContain('height="300"'); // the block's own height
    expect(sidecars[1]!.svg).toContain('fill="#ff0000"');
    expect(sidecars[1]!.svg).toContain('viewBox="0 0 ');
  });

  it('an empty ink block still gets a sidecar, an image without an overlay gets none, and the SVG is deterministic', () => {
    const doc = createNoteDoc();
    contentFragment(doc).insert(0, [inkBlockNode('e1', 100), imageNode('i1', SHA, 'plain')]);
    const sidecars = inkSidecarsOf(doc);
    expect(sidecars.map((s) => s.blockId)).toEqual(['e1']);
    expect(sidecars[0]!.svg).toContain('width="800" height="100"');
    expect(inkSidecarsOf(hybrid()).map((s) => s.svg)).toEqual(inkSidecarsOf(hybrid()).map((s) => s.svg));
    const bytes = Y.encodeStateAsUpdate(hybrid());
    expect(inkSidecarsOfState(bytes)).toHaveLength(2);
  });

  it('an image with no overlay is exported by its line alone', () => {
    const doc = createNoteDoc();
    contentFragment(doc).insert(0, [imageNode('i1', SHA, '')]);
    expect(noteToMarkdown(doc)).toBe(`![](/api/v1/savesphere/blobs/${SHA}) ^i1\n`);
  });
});

describe('Markdown import: our own ink lines are never a regular image', () => {
  it('a fresh import drops an ink line and keeps an image line as the plain-text link it always was', () => {
    const built = markdownToDoc('Before\n\n![ink](x.ink/abc123.svg) ^abc123\n\n![photo](https://example.com/a.png)\n\nAfter\n').doc;
    const ir = docToIR(built);
    expect(ir.map((b) => b.type)).toEqual(['paragraph', 'paragraph', 'paragraph']);
    expect(JSON.stringify(ir)).not.toContain('abc123');
    expect(JSON.stringify(ir[1])).toContain('photo');
  });

  it('an image line with an unknown ID falls back to its text paragraph (with the ID when ids are trusted)', () => {
    const { blocks, opaqueNotes } = markdownToIR('![pic](../_attachments/x.png) ^zz9\n', { blockIdSuffix: true });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.type).toBe('paragraph');
    expect(blocks[0]!.id).toBe('zz9');
    expect(opaqueNotes).toEqual([{ kind: 'image-as-text', blockId: 'zz9' }]);
  });

  it('other images are unchanged and lines that merely contain an image are plain text', () => {
    const { blocks } = markdownToIR('see ![a](b.png) here ^id1\n\n![x](y.png)\n', { blockIdSuffix: true });
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'paragraph']);
    expect(blocks.every((b) => b.opaque === undefined)).toBe(true);
  });
});

describe('applyMarkdownEdit with opaque ink and image lines', () => {
  const apply = (doc: Y.Doc, before: string, after: string) => applyMarkdownEdit(doc, before, after, { trustBlockIds: true });

  it('unchanged Markdown leaves the document byte-identical and writes no update', () => {
    const doc = hybrid();
    const md = noteToMarkdown(doc);
    const before = state(doc);
    let updates = 0;
    doc.on('update', () => { updates += 1; });
    const report = apply(doc, md, md);
    expect(updates).toBe(0);
    expect(state(doc)).toBe(before);
    expect(report).toMatchObject({ inserted: 0, deleted: 0, modified: 0, baseMatches: true, notes: [] });
  });

  it('a text edit elsewhere keeps both atoms and their strokes untouched', () => {
    const doc = hybrid();
    const md = noteToMarkdown(doc);
    const inkEl = contentFragment(doc).toArray()[1];
    apply(doc, md, md.replace('Between ^p2', 'Between the lines ^p2'));
    expect(contentFragment(doc).toArray()[1]).toBe(inkEl);
    expect(strokeKeys(doc, 'ink1')).toEqual(['s1', 's2']);
    expect(strokeKeys(doc, 'img1')).toEqual(['o1']);
    expect(doc.getXmlFragment('content').toString()).toContain('Between the lines');
  });

  it('deleting the line deletes the node and its strokes; deleting the image line removes its overlay', () => {
    const doc = hybrid();
    const md = noteToMarkdown(doc);
    const report = apply(doc, md, md.replace('![ink](item.ink/ink1.svg) ^ink1\n\n', ''));
    expect(report.deleted).toBe(1);
    expect(topIds(doc)).toEqual(['p1', 'p2', 'img1', 'p3']);
    expect(strokeKeys(doc, 'ink1')).toEqual([]);
    expect(strokeKeys(doc, 'img1')).toEqual(['o1']);
    const md2 = noteToMarkdown(doc);
    apply(doc, md2, md2.split('\n\n').filter((b) => !b.startsWith('![A')).join('\n\n'));
    expect(topIds(doc)).toEqual(['p1', 'p2', 'p3']);
    expect(strokeKeys(doc, 'img1')).toEqual([]);
  });

  it('moving the line moves the node with its attributes and keeps the strokes', () => {
    const doc = hybrid();
    const md = noteToMarkdown(doc);
    const blocks = md.trimEnd().split('\n\n');
    const moved = [blocks[0]!, blocks[2]!, blocks[3]!, blocks[1]!, blocks[4]!].join('\n\n') + '\n';
    const report = apply(doc, md, moved);
    expect(topIds(doc)).toEqual(['p1', 'p2', 'img1', 'ink1', 'p3']);
    expect(report.moved).toBeGreaterThanOrEqual(1);
    const ink = contentFragment(doc).toArray()[3] as Y.XmlElement;
    expect(ink.getAttribute('height')).toBe(300);
    expect(ink.getAttribute('paper')).toBe('ruled');
    const image = contentFragment(doc).toArray()[2] as Y.XmlElement;
    expect(image.getAttribute('sha256')).toBe(SHA);
    expect(image.getAttribute('alt')).toBe('A [chart]');
    expect(strokeKeys(doc, 'ink1')).toEqual(['s1', 's2']);
    expect(strokeKeys(doc, 'img1')).toEqual(['o1']);
    expect(collectOrphanedInk(doc)).toEqual([]);
  });

  it('an edit inside an opaque line is ignored with a note, even a changed alt text, source or label', () => {
    const doc = hybrid();
    const md = noteToMarkdown(doc);
    const before = state(doc);
    const edited = md.replace('![ink](item.ink/ink1.svg)', '![a drawing](elsewhere.ink/ink1.svg)').replace('![A \\[chart\\]](/api/v1/savesphere/blobs/', '![renamed](/api/v1/savesphere/blobs/z');
    const report = apply(doc, md, edited);
    expect(state(doc)).toBe(before);
    expect(report.notes).toEqual(expect.arrayContaining([{ kind: 'opaque-edit-ignored', blockId: 'ink1' }, { kind: 'opaque-edit-ignored', blockId: 'img1' }]));
  });

  it('a line with an unknown ID creates no node: an ink line is dropped and an image line is a paragraph', () => {
    const doc = hybrid();
    const md = noteToMarkdown(doc);
    const report = apply(doc, md, `${md}\n![ink](item.ink/nope1.svg) ^nope1\n\n![x](../_attachments/f.png) ^nope2\n`);
    expect(report.notes).toEqual([{ kind: 'unknown-ink-dropped', blockId: 'nope1' }, { kind: 'image-as-text', blockId: 'nope2' }]);
    expect(topIds(doc)).toEqual(['p1', 'ink1', 'p2', 'img1', 'p3', 'nope2']);
    expect((contentFragment(doc).toArray()[5] as Y.XmlElement).nodeName).toBe('paragraph');
  });

  it('a duplicated opaque line does not duplicate the node', () => {
    const doc = hybrid();
    const md = noteToMarkdown(doc);
    const report = apply(doc, md, md.replace('Outro ^p3', 'Outro ^p3\n\n![ink](item.ink/ink1.svg) ^ink1'));
    expect(topIds(doc)).toEqual(['p1', 'ink1', 'p2', 'img1', 'p3']);
    expect(report.notes).toEqual([{ kind: 'duplicate-opaque-line', blockId: 'ink1' }]);
  });

  it('an untrusted file still keeps its ink and image nodes: the suffix is only a key for them, never a new node', () => {
    const doc = hybrid();
    const md = noteToMarkdown(doc);
    const inkEl = contentFragment(doc).toArray()[1];
    const report = applyMarkdownEdit(doc, md, md, { trustBlockIds: false });
    expect(report.deleted).toBe(0);
    expect(contentFragment(doc).toArray()[1]).toBe(inkEl);
    expect(strokeKeys(doc, 'ink1')).toEqual(['s1', 's2']);
    expect(topIds(doc).filter((id) => id === 'ink1' || id === 'img1')).toEqual(['ink1', 'img1']);
  });

  it('round trips through a copy: export, apply to a second replica, same visible Markdown', () => {
    const doc = hybrid();
    const twin = copyOf(doc);
    const edited = noteToMarkdown(doc).replace('Outro ^p3', 'Outro, edited ^p3');
    apply(twin, noteToMarkdown(twin), edited);
    expect(noteToMarkdown(twin)).toBe(edited);
  });
});

describe('mergeText3 with opaque ink and image lines', () => {
  const base = noteToMarkdown(hybrid());
  const inkLine = '![ink](item.ink/ink1.svg) ^ink1';

  it('a concurrent text edit and an untouched ink line merge cleanly', () => {
    const ours = base.replace('Intro text ^p1', 'Intro text, ours ^p1');
    const theirs = base.replace('Outro ^p3', 'Outro, theirs ^p3');
    const merged = mergeText3(base, ours, theirs);
    expect(merged).toContain(inkLine);
    expect(merged).toContain('ours');
    expect(merged).toContain('theirs');
  });

  it('delete against keep: the line is gone even when the other side edited inside it', () => {
    const deleted = base.replace(`${inkLine}\n\n`, '');
    const editedInside = base.replace('![ink](item.ink/ink1.svg)', '![sketch](item.ink/ink1.svg)');
    const merged = mergeText3(base, deleted, editedInside);
    expect(merged).not.toContain('ink1');
    expect(merged).not.toContain('sketch');
    expect(mergeText3(base, editedInside, deleted)).toBe(merged);
  });

  it('an edit inside the line on one side only is dropped when the other side edits elsewhere', () => {
    const editedInside = base.replace('![ink](item.ink/ink1.svg)', '![sketch](item.ink/ink1.svg)');
    const elsewhere = base.replace('Outro ^p3', 'Outro, other ^p3');
    const merged = mergeText3(base, editedInside, elsewhere);
    expect(merged).toContain(inkLine);
    expect(merged).toContain('Outro, other');
    expect(merged).not.toContain('sketch');
  });

  it('moving the line on one side and editing text on the other keeps one intact line', () => {
    const blocks = base.trimEnd().split('\n\n');
    const moved = [blocks[1]!, blocks[0]!, ...blocks.slice(2)].join('\n\n') + '\n';
    const ours = base.replace('Between ^p2', 'Between, edited ^p2');
    const merged = mergeText3(base, ours, moved);
    expect(merged.split(inkLine)).toHaveLength(2);
    expect(merged).toContain('Between, edited');
  });

  it('text that has no such line merges exactly as before', () => {
    expect(mergeText3('a b c', 'a x c', 'a b y')).toBe('a x y');
  });
});
