import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { BLOCK_ID_ATTR, contentFragment, createNoteDoc } from './doc.js';
import { noteStateToMarkdown, noteToMarkdown } from './markdown.js';

type Part = string | [string, Record<string, unknown>] | Y.XmlElement;

function text(parts: Part[]): Y.XmlText[] | Array<Y.XmlText | Y.XmlElement> {
  const out: Array<Y.XmlText | Y.XmlElement> = [];
  let current: Y.XmlText | null = null;
  let pos = 0;
  for (const part of parts) {
    if (part instanceof Y.XmlElement) { out.push(part); current = null; pos = 0; continue; }
    if (current === null) { current = new Y.XmlText(); out.push(current); pos = 0; }
    const [value, attrs] = typeof part === 'string' ? [part, undefined] : part;
    current.insert(pos, value, attrs);
    pos += value.length;
  }
  return out;
}

function el(name: string, attrs: Record<string, string | number | boolean>, children: Array<Y.XmlElement | Y.XmlText> = []): Y.XmlElement {
  const node = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v as string);
  if (children.length > 0) node.insert(0, children);
  return node;
}

const p = (id: string, ...parts: Part[]): Y.XmlElement => el('paragraph', { [BLOCK_ID_ATTR]: id }, text(parts));
const h = (level: number, id: string, value: string): Y.XmlElement => el('heading', { level, [BLOCK_ID_ATTR]: id }, text([value]));
const li = (...children: Y.XmlElement[]): Y.XmlElement => el('listItem', {}, children);
const wl = (attrs: Record<string, string>): Y.XmlElement => el('wikilink', attrs);

function docOf(...blocks: Y.XmlElement[]): Y.Doc {
  const doc = createNoteDoc();
  contentFragment(doc).insert(0, blocks);
  return doc;
}

const md = (...blocks: Y.XmlElement[]): string => noteToMarkdown(docOf(...blocks), { titleOf: (id) => ({ item2: 'Second note', item3: 'A | B' } as Record<string, string>)[id] });

describe('noteToMarkdown goldens', () => {
  it('headings and paragraphs keep block ids as a trailing ^suffix', () => {
    expect(md(h(1, 'h1', 'Title'), p('p1', 'Plain text.'), h(3, 'h3', 'Deep'))).toBe('# Title ^h1\n\nPlain text. ^p1\n\n### Deep ^h3\n');
  });

  it('inline marks, nesting, link and code spans', () => {
    expect(md(p('p1', 'a ', ['bold', { bold: {} }], ' ', ['both', { bold: {}, italic: {} }], ' ', ['gone', { strike: {} }], ' ', ['x`y', { code: {} }], ' ', ['site', { link: { href: 'https://e.com/a b(1)' } }])))
      .toBe('a **bold** ***both*** ~~gone~~ ``x`y`` [site](https://e.com/a%20b%281%29) ^p1\n');
    expect(md(p('p1', ['  padded  ', { bold: {} }]))).toBe('  **padded**   ^p1\n');
  });

  it('escapes markdown syntax in text and at line starts', () => {
    expect(md(p('p1', '*not* _em_ [x] <b> `c` \\ ~~s~~'))).toBe('\\*not\\* \\_em\\_ \\[x\\] \\<b\\> \\`c\\` \\\\ \\~\\~s\\~\\~ ^p1\n');
    expect(md(p('p1', '# not a heading'), p('p2', '1. not a list'), p('p3', '- not a bullet'))).toBe('\\# not a heading ^p1\n\n1\\. not a list ^p2\n\n\\- not a bullet ^p3\n');
  });

  it('bullet, ordered and nested lists', () => {
    const nested = el('bulletList', {}, [li(p('c1', 'child'))]);
    expect(md(el('bulletList', {}, [li(p('a', 'one'), nested), li(p('b', 'two'))]), el('orderedList', { start: 3 }, [li(p('x', 'three')), li(p('y', 'four'))])))
      .toBe('- one ^a\n  - child ^c1\n- two ^b\n\n3. three ^x\n4. four ^y\n');
  });

  it('task lists', () => {
    const task = (checked: boolean, id: string, value: string): Y.XmlElement => el('taskItem', { checked }, [p(id, value)]);
    expect(md(el('taskList', {}, [task(false, 't1', 'open'), task(true, 't2', 'done')]))).toBe('- [ ] open ^t1\n- [x] done ^t2\n');
  });

  it('blockquote around two paragraphs', () => {
    expect(md(el('blockquote', {}, [p('q1', 'one'), p('q2', 'two')]))).toBe('> one ^q1\n>\n> two ^q2\n');
  });

  it('code blocks: language, id on its own line, fence longer than any backtick run', () => {
    const code = (language: string, id: string, body: string): Y.XmlElement => el('codeBlock', { language, [BLOCK_ID_ATTR]: id }, text([body]));
    expect(md(code('ts', 'c1', 'const x = 1;\nlet y = `t`;'))).toBe('```ts\nconst x = 1;\nlet y = `t`;\n```\n^c1\n');
    expect(md(code('', 'c2', 'a ``` b'))).toBe('````\na ``` b\n````\n^c2\n');
    expect(md(code('bad lang!', 'c3', 'x'))).toBe('```\nx\n```\n^c3\n');
  });

  it('math blocks use $$ and keep the id', () => {
    expect(md(el('mathBlock', { [BLOCK_ID_ATTR]: 'm1' }, text(['\\int_0^1 x\\,dx'])))).toBe('$$\n\\int_0^1 x\\,dx\n$$\n^m1\n');
  });

  it('tables render a GFM pipe table with escaped pipes and the first row as header', () => {
    const cell = (name: string, value: string): Y.XmlElement => el(name, {}, [p('x', value)]);
    const row = (name: string, ...values: string[]): Y.XmlElement => el('tableRow', {}, values.map((v) => cell(name, v)));
    expect(md(el('table', {}, [row('tableHeader', 'A', 'B'), row('tableCell', 'a|1', ''), row('tableCell', 'x')]))).toBe('| A | B |\n| --- | --- |\n| a\\|1 |  |\n| x |  |\n');
  });

  it('wikilinks: title lookup, block ids, labels, unresolved text, escaping', () => {
    expect(md(p('p1', 'see ', wl({ targetItemId: 'item2', label: 'Second note' }), ' and ', wl({ targetItemId: 'item2', blockId: 'b9', label: 'that part' }), ' and ', wl({ targetText: 'Draft', label: '' }), ' and ', wl({ targetItemId: 'item3', label: 'A | B' }), ' and ', wl({ targetItemId: 'gone', label: 'Old name' }))))
      .toBe('see [[Second note]] and [[Second note#^b9|that part]] and [[Draft]] and [[A \\| B]] and [[Old name]] ^p1\n');
  });

  it('hard breaks, horizontal rules and an empty note', () => {
    expect(md(el('paragraph', { [BLOCK_ID_ATTR]: 'p1' }, text(['a', el('hardBreak', {}), 'b'])), el('horizontalRule', {}))).toBe('a\\\nb ^p1\n\n---\n');
    expect(noteToMarkdown(createNoteDoc())).toBe('');
    expect(md(el('paragraph', { [BLOCK_ID_ATTR]: 'e' }))).toBe('');
  });

  it('renders from a stored state exactly as from the live document', () => {
    const doc = docOf(h(2, 'h', 'Hi'), p('p', 'there'));
    expect(noteStateToMarkdown(Y.encodeStateAsUpdate(doc))).toBe(noteToMarkdown(doc));
  });
});
