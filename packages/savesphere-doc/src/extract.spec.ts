import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { contentFragment, createNoteDoc } from './doc.js';
import { extractFromDoc, extractLinks, extractPassages, extractUnresolvedLinks } from './extract.js';
import { bulletList, heading, paragraph, sequentialIds, table, wikilink, prng } from './__fixtures__/note-builder.js';

function sample(): Y.Doc {
  const doc = createNoteDoc();
  const nextId = sequentialIds('x');
  const withLink = new Y.XmlElement('paragraph');
  withLink.setAttribute('blockId', 'p-link');
  const before = new Y.XmlText();
  before.insert(0, 'See ');
  const after = new Y.XmlText();
  after.insert(0, ' and ');
  const after2 = new Y.XmlText();
  after2.insert(0, ' too.');
  withLink.insert(0, [before, wikilink('item-1', 'Alpha note'), after, wikilink('item-2', 'Beta', 'blk-9'), after2]);
  const task = new Y.XmlElement('taskList');
  const taskItem = new Y.XmlElement('taskItem');
  taskItem.setAttribute('checked', 'false');
  taskItem.insert(0, [paragraph('Ship the spike', 'p-task')]);
  task.insert(0, [taskItem]);
  const quote = new Y.XmlElement('blockquote');
  quote.insert(0, [paragraph('Quoted words', 'p-quote')]);
  const code = new Y.XmlElement('codeBlock');
  code.setAttribute('blockId', 'p-code');
  const codeText = new Y.XmlText();
  codeText.insert(0, 'const a = 1;');
  code.insert(0, [codeText]);
  const math = new Y.XmlElement('mathBlock');
  math.setAttribute('blockId', 'p-math');
  const mathText = new Y.XmlText();
  mathText.insert(0, 'E = mc^2');
  math.insert(0, [mathText]);
  const empty = paragraph('   ', 'p-empty');
  contentFragment(doc).insert(0, [
    heading('Title here', 'p-head'),
    withLink,
    bulletList(['first item', 'second item'], nextId),
    task,
    quote,
    code,
    math,
    empty,
    table(2, 2, 2, nextId, prng(3)),
  ]);
  return doc;
}

describe('passage and link extraction (spike 861 criterion b)', () => {
  it('produces one passage per non-empty text block with the right field kind', () => {
    const passages = extractPassages(sample());
    expect(passages.slice(0, 8)).toEqual([
      { blockId: 'p-head', fieldKind: 'heading', text: 'Title here' },
      { blockId: 'p-link', fieldKind: 'paragraph', text: 'See Alpha note and Beta too.' },
      { blockId: 'x000000', fieldKind: 'list-item', text: 'first item' },
      { blockId: 'x000001', fieldKind: 'list-item', text: 'second item' },
      { blockId: 'p-task', fieldKind: 'task', text: 'Ship the spike' },
      { blockId: 'p-quote', fieldKind: 'quote', text: 'Quoted words' },
      { blockId: 'p-code', fieldKind: 'code', text: 'const a = 1;' },
      { blockId: 'p-math', fieldKind: 'math', text: 'E = mc^2' },
    ]);
    const cells = passages.slice(8);
    expect(cells).toHaveLength(4);
    expect(cells.every(p => p.fieldKind === 'table-cell')).toBe(true);
    expect(passages.find(p => p.blockId === 'p-empty')).toBeUndefined();
  });

  it('extracts wikilinks with the containing block, target item and optional target block', () => {
    expect(extractLinks(sample())).toEqual([
      { blockId: 'p-link', targetItemId: 'item-1', label: 'Alpha note' },
      { blockId: 'p-link', targetItemId: 'item-2', targetBlockId: 'blk-9', label: 'Beta' },
    ]);
  });

  it('skips blocks without an ID and wikilinks without a target', () => {
    const doc = createNoteDoc();
    const bare = new Y.XmlElement('paragraph');
    bare.insert(0, [new Y.XmlText('no id here')]);
    const broken = new Y.XmlElement('paragraph');
    broken.setAttribute('blockId', 'b1');
    const broken1 = new Y.XmlElement('wikilink');
    broken.insert(0, [broken1]);
    contentFragment(doc).insert(0, [bare, broken]);
    expect(extractFromDoc(doc)).toEqual({ passages: [], links: [] });
  });

  it('extracts the same result from a replica that only received updates', () => {
    const doc = sample();
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));
    expect(extractFromDoc(replica)).toEqual(extractFromDoc(doc));
  });
});

describe('extractUnresolvedLinks', () => {
  it('returns text-only wikilinks apart from resolved links, and ignores links with neither target', () => {
    const doc = createNoteDoc();
    const host = new Y.XmlElement('paragraph');
    host.setAttribute('blockId', 'p-host');
    const textOnly = new Y.XmlElement('wikilink');
    textOnly.setAttribute('targetText', 'Future note');
    textOnly.setAttribute('blockId', 'blk-3');
    textOnly.setAttribute('label', 'soon');
    const empty = new Y.XmlElement('wikilink');
    empty.setAttribute('label', 'nowhere');
    host.insert(0, [textOnly, wikilink('item-1', 'Alpha'), empty]);
    contentFragment(doc).insert(0, [host]);
    expect(extractUnresolvedLinks(doc)).toEqual([{ blockId: 'p-host', targetText: 'Future note', targetBlockId: 'blk-3', label: 'soon' }]);
    expect(extractLinks(doc)).toEqual([{ blockId: 'p-host', targetItemId: 'item-1', label: 'Alpha' }]);
  });
});
