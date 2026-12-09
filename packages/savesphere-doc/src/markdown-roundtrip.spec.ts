import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { BLOCK_ID_ATTR, contentFragment, createNoteDoc } from './doc.js';
import { noteToMarkdown } from './markdown.js';
import { docToIR, keyOf, markdownToDoc, markdownToIR } from './markdown-to-doc.js';
import type { Block } from './markdown-to-doc.js';
import { prng } from './__fixtures__/note-builder.js';

/**
 * The exporter fixes of Milestone 919 (PD-195): nested task children, adjacent lists, raw front matter, mixed task/plain lists, plus a property-style check that
 * `noteToMarkdown` then `markdownToDoc` (block IDs trusted, as in a mirror file) returns the same document.
 */

const trusted = { blockIdSuffix: true } as const;
let idCounter = 0;
const nextId = (): string => `r${(idCounter++).toString(36).padStart(5, '0')}`;
const reimportIds = (): (() => string) => { let n = 0; return () => `z${(n++).toString(36).padStart(5, '0')}`; };

type Part = string | [string, Record<string, unknown>];
function text(parts: Part[]): Y.XmlText[] {
  const t = new Y.XmlText();
  // applyDelta (not insert): an insert without attributes would inherit the mark of the run before it
  t.applyDelta(parts.map((part) => (typeof part === 'string' ? { insert: part } : { insert: part[0], attributes: part[1] })));
  return [t];
}
function el(name: string, attrs: Record<string, string | number | boolean>, children: Array<Y.XmlElement | Y.XmlText> = []): Y.XmlElement {
  const node = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v as string);
  if (children.length > 0) node.insert(0, children);
  return node;
}
const p = (id: string, ...parts: Part[]): Y.XmlElement => el('paragraph', { [BLOCK_ID_ATTR]: id }, text(parts));
const li = (...children: Y.XmlElement[]): Y.XmlElement => el('listItem', {}, children);
const task = (checked: boolean, ...children: Y.XmlElement[]): Y.XmlElement => el('taskItem', { checked }, children);
const bullets = (...items: Y.XmlElement[]): Y.XmlElement => el('bulletList', {}, items);
const tasks = (...items: Y.XmlElement[]): Y.XmlElement => el('taskList', {}, items);
const ordered = (...items: Y.XmlElement[]): Y.XmlElement => el('orderedList', {}, items);

function docOf(...blocks: Y.XmlElement[]): Y.Doc {
  const doc = createNoteDoc();
  contentFragment(doc).insert(0, blocks);
  return doc;
}

/** The document the text parses to, with every ID the text carried. */
const reimport = (markdown: string): Y.Doc => markdownToDoc(markdown, { makeId: reimportIds(), ...trusted }).doc;
/** A text block inside a table cell has no line of its own, so it carries no ID suffix (documented in `markdown.ts`): its ID is not compared. */
const withIds = (b: Block, inCell = false): unknown => ({ type: b.type, attrs: b.attrs, id: inCell ? undefined : b.id, inline: b.inline, children: b.children?.map((c) => withIds(c, inCell || b.type === 'tableCell' || b.type === 'tableHeader')) });
const shape = (doc: Y.Doc): unknown[] => docToIR(doc).filter((b) => !(b.type === 'paragraph' && (b.inline ?? []).length === 0)).map((b) => withIds(b));
/** One export, one import, one export: a fixpoint, and the document read back equals the one written. */
function expectRoundTrip(doc: Y.Doc, options = {}): string {
  const first = noteToMarkdown(doc, options);
  const back = reimport(first);
  expect(shape(back)).toEqual(shape(doc));
  expect(noteToMarkdown(back, options)).toBe(first);
  return first;
}

describe('exporter fixes (Milestone 919)', () => {
  it('indents the children of a task item by two spaces, so a list nested in a task item round-trips', () => {
    const doc = docOf(tasks(task(false, p('t1', 'parent'), bullets(li(p('c1', 'child one')), li(p('c2', 'child two')))), task(true, p('t2', 'next'))));
    const md = expectRoundTrip(doc);
    expect(md).toBe('- [ ] parent ^t1\n  - child one ^c1\n  - child two ^c2\n- [x] next ^t2\n');
  });

  it('round-trips a nested task list, an ordered list under a task and a second paragraph in a task item', () => {
    const doc = docOf(
      tasks(task(false, p('a1', 'outer'), tasks(task(true, p('a2', 'inner done')), task(false, p('a3', 'inner open'))))),
      tasks(task(false, p('b1', 'first paragraph'), p('b2', 'second paragraph'), ordered(li(p('b3', 'one')), li(p('b4', 'two'))))),
    );
    const md = expectRoundTrip(doc);
    expect(md).toContain('- [ ] outer ^a1\n  - [x] inner done ^a2\n  - [ ] inner open ^a3');
    expect(md).toContain('* [ ] first paragraph ^b1\n\n  second paragraph ^b2\n  1. one ^b3\n  2. two ^b4');
  });

  it('keeps two adjacent bullet lists apart by flipping the marker, and a third goes back to the first marker', () => {
    const doc = docOf(bullets(li(p('a', 'one')), li(p('b', 'two'))), bullets(li(p('c', 'three'))), bullets(li(p('d', 'four'))));
    const md = expectRoundTrip(doc);
    expect(md).toBe('- one ^a\n- two ^b\n\n* three ^c\n\n- four ^d\n');
    expect(docToIR(reimport(md)).map((b) => b.type)).toEqual(['bulletList', 'bulletList', 'bulletList']);
  });

  it('keeps adjacent ordered lists apart with the other delimiter, and a bullet list after a task list too', () => {
    const doc = docOf(ordered(li(p('a', 'one'))), ordered(li(p('b', 'two'))), tasks(task(false, p('c', 'todo'))), bullets(li(p('d', 'plain'))));
    const md = expectRoundTrip(doc);
    expect(md).toBe('1. one ^a\n\n1) two ^b\n\n- [ ] todo ^c\n\n* plain ^d\n');
  });

  it('flips markers inside a quote and inside a list item as well', () => {
    const doc = docOf(
      el('blockquote', {}, [bullets(li(p('a', 'one'))), bullets(li(p('b', 'two')))]),
      bullets(li(p('c', 'item'), bullets(li(p('d', 'n1'))), bullets(li(p('e', 'n2'))))),
    );
    const md = expectRoundTrip(doc);
    expect(md).toContain('> - one ^a\n>\n> * two ^b');
  });

  it('does not flip the marker for lists that are not adjacent', () => {
    const doc = docOf(bullets(li(p('a', 'one'))), p('m', 'between'), bullets(li(p('b', 'two'))));
    expect(expectRoundTrip(doc)).toBe('- one ^a\n\nbetween ^m\n\n- two ^b\n');
  });

  it('re-imports a mixed list of tasks and plain items as separate task and bullet lists, which then round-trip', () => {
    const imported = markdownToDoc('- plain\n- [ ] todo\n- [x] done\n- plain again\n', { makeId: reimportIds() }).doc;
    expect(docToIR(imported).map((b) => b.type)).toEqual(['bulletList', 'taskList', 'bulletList']);
    expect(docToIR(imported)[1]!.children).toHaveLength(2);
    const md = noteToMarkdown(imported);
    expect(md).toContain('- plain');
    expect(shape(reimport(md))).toEqual(shape(imported));
    expect(noteToMarkdown(reimport(md))).toBe(md);
  });

  it('writes the raw front matter at the top when it is given, and a re-import returns it untouched', () => {
    const raw = 'savesphere_id: abc\ntype: note\ntags: [a, b]\ncustom: "kept as typed"  # a comment\nlist:\n  - x\n  - y';
    const doc = docOf(p('a', 'body text'));
    const md = noteToMarkdown(doc, { frontMatterRaw: raw });
    expect(md).toBe(`---\n${raw}\n---\n\nbody text ^a\n`);
    const built = markdownToDoc(md, { makeId: reimportIds(), ...trusted });
    expect(built.frontMatter).toBe(raw);
    expect(noteToMarkdown(built.doc, { frontMatterRaw: built.frontMatter })).toBe(md);
    expect(noteToMarkdown(createNoteDoc(), { frontMatterRaw: raw })).toBe(`---\n${raw}\n---\n`);
  });

  it('refuses to emit a front matter block that would close early, and an empty one', () => {
    const doc = docOf(p('a', 'body'));
    expect(noteToMarkdown(doc, { frontMatterRaw: 'a: 1\n---\nb: 2' })).toBe('body ^a\n');
    expect(noteToMarkdown(doc, { frontMatterRaw: 'a: 1\n...' })).toBe('body ^a\n');
    expect(noteToMarkdown(doc, { frontMatterRaw: '  \n' })).toBe('body ^a\n');
    expect(noteToMarkdown(doc, { frontMatterRaw: null })).toBe('body ^a\n');
  });

  it('a note that starts with a horizontal rule is not mistaken for front matter on re-import', () => {
    const doc = docOf(el('horizontalRule', {}), p('a', 'after'), el('horizontalRule', {}), p('b', 'end'));
    const md = noteToMarkdown(doc);
    expect(md.startsWith('***\n')).toBe(true);
    expect(shape(reimport(md))).toEqual(shape(doc));
  });

  it('accepted losses stay small: soft breaks become a space, image titles and table alignment are dropped', () => {
    const imported = markdownToDoc('line one\nline two\n\n![alt](https://a.test/x.png "a title")\n\n| a | b |\n|:-:|--:|\n| 1 | 2 |\n', { makeId: reimportIds() }).doc;
    const md = noteToMarkdown(imported);
    expect(md).toContain('line one line two');
    expect(md).not.toContain('a title');
    expect(md).toContain('| --- | --- |');
    expect(noteToMarkdown(reimport(md))).toBe(md);
  });
});

// ---- property-style round trip -------------------------------------------------------------------------------------------------------------------------------------
const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'x-ray', 'café', 'naïve', '日本語', 'a_b', '2*3', '#tag', '1.', '- dash', '> quote', '[bracket]', '`tick`', 'tilde~', '<tag>', 'pipe|', 'back\\slash', '+plus'];

function genInline(rnd: () => number): Part[] {
  const parts: Part[] = [];
  const n = 1 + Math.floor(rnd() * 4);
  for (let i = 0; i < n; i++) {
    const word = `${WORDS[Math.floor(rnd() * WORDS.length)]} ${WORDS[Math.floor(rnd() * WORDS.length)]}`;
    const r = rnd();
    // whitespace at the edge of a mark moves outside it on export (Markdown cannot mark it), so the separators are always plain text
    if (i > 0) parts.push(' ');
    const lead = '';
    if (r < 0.15) parts.push([`${lead}${word}`, { bold: {} }]);
    else if (r < 0.25) parts.push([`${lead}${word}`, { italic: {} }]);
    else if (r < 0.32) parts.push([`${lead}${word}`, { link: { href: 'https://example.test/a?b=1' } }]);
    else if (r < 0.37) parts.push([`${lead}${word}`, { code: {} }]);
    else parts.push(`${lead}${word}`);
  }
  return parts;
}

function genBlock(rnd: () => number, depth: number): Y.XmlElement {
  const r = rnd();
  if (r < 0.3) return p(nextId(), ...genInline(rnd));
  if (r < 0.38) return el('heading', { level: 1 + Math.floor(rnd() * 6), [BLOCK_ID_ATTR]: nextId() }, text(genInline(rnd).map((x) => (typeof x === 'string' ? x : x[0]))));
  if (r < 0.46) return el('horizontalRule', {});
  if (r < 0.52) {
    const code = el('codeBlock', { [BLOCK_ID_ATTR]: nextId(), ...(rnd() < 0.5 ? { language: 'ts' } : {}) }, text([`const x = ${Math.floor(rnd() * 100)};\n// a ${WORDS[Math.floor(rnd() * WORDS.length)]}`]));
    return code;
  }
  if (depth >= 3 || r < 0.6) return p(nextId(), ...genInline(rnd));
  const items = (kind: 'li' | 'task'): Y.XmlElement[] => Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => {
    const kids: Y.XmlElement[] = [p(nextId(), ...genInline(rnd))];
    if (rnd() < 0.25) kids.push(p(nextId(), ...genInline(rnd)));
    if (rnd() < 0.4) kids.push(genList(rnd, depth + 1));
    return kind === 'li' ? li(...kids) : task(rnd() < 0.5, ...kids);
  });
  if (r < 0.7) return bullets(...items('li'));
  if (r < 0.78) return tasks(...items('task'));
  if (r < 0.86) return ordered(...items('li'));
  if (r < 0.93) return el('blockquote', {}, [p(nextId(), ...genInline(rnd)), ...Array.from({ length: Math.floor(rnd() * 2) }, () => genBlock(rnd, depth + 1)).filter((b) => b.nodeName !== 'horizontalRule')]);
  const cell = (head: boolean): Y.XmlElement => el(head ? 'tableHeader' : 'tableCell', {}, [p(nextId(), ...genInline(rnd).map((x): Part => (typeof x === 'string' ? x : x[0])))]);
  return el('table', {}, [el('tableRow', {}, [cell(true), cell(true)]), el('tableRow', {}, [cell(false), cell(false)])]);
}
function genList(rnd: () => number, depth: number): Y.XmlElement {
  for (;;) {
    const b = genBlock(rnd, depth);
    if (['bulletList', 'taskList', 'orderedList'].includes(b.nodeName)) return b;
    if (rnd() < 0.2) return bullets(li(p(nextId(), 'fallback')));
  }
}

describe('property: noteToMarkdown then markdownToDoc returns the same document', () => {
  for (let seed = 1; seed <= 120; seed++) {
    it(`seed ${seed}`, () => {
      const rnd = prng(seed);
      const blocks: Y.XmlElement[] = [];
      const count = 2 + Math.floor(rnd() * 8);
      for (let i = 0; i < count; i++) {
        blocks.push(genBlock(rnd, 0));
      }
      const doc = docOf(...blocks);
      expectRoundTrip(doc);
      // the front matter rides along without changing the body
      const withFm = noteToMarkdown(doc, { frontMatterRaw: 'savesphere_id: s1\nunknown: keep me' });
      const built = markdownToDoc(withFm, { makeId: reimportIds(), ...trusted });
      expect(built.frontMatter).toBe('savesphere_id: s1\nunknown: keep me');
      expect(markdownToIR(withFm, trusted).blocks.map(keyOf)).toEqual(markdownToIR(noteToMarkdown(doc), trusted).blocks.map(keyOf));
    });
  }
});
