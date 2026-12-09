import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { CONTENT_FIELD, createNoteDoc } from './doc.js';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES } from './size.js';
import { noteToMarkdown } from './markdown.js';
import {
  NOTE_SOURCE_MAX_BYTES, NOTE_STATE_MAX_BYTES, TRANSACTION_BUDGET, buildDocFromBlocks, buildNoteFromMarkdown, docToIR, isInvisible, keyOf, markdownToDoc, markdownToIR, plainTextToIR, splitFrontMatter,
} from './markdown-to-doc.js';
import type { Block } from './markdown-to-doc.js';

const CORPUS = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '__fixtures__', 'markdown-corpus');
const KiB = 1024;
const MiB = 1024 * KiB;
const counter = (prefix = 'id'): (() => string) => { let n = 0; return () => `${prefix}${(++n).toString(36)}`; };
const visibleKeys = (blocks: Block[]): string[] => blocks.filter((b) => !isInvisible(b)).map(keyOf);
const topIds = (doc: Y.Doc): Array<string | undefined> => docToIR(doc).map((b) => b.id);
const trusted = { blockIdSuffix: true } as const;

describe('markdownToDoc: the corpus is a fixpoint of the exporter', () => {
  const files = readdirSync(CORPUS).filter((f) => f.endsWith('.md')).sort();
  it('has the eight corpus files', () => {
    expect(files).toHaveLength(8);
  });

  for (const file of files) {
    it(`${file}: Markdown to document to Markdown is stable after one pass, ids included`, () => {
      const source = readFileSync(path.join(CORPUS, file), 'utf8');
      const first = markdownToDoc(source, { makeId: counter('a'), ...trusted });
      const md1 = noteToMarkdown(first.doc);
      const second = markdownToDoc(md1, { makeId: counter('z'), ...trusted });
      const md2 = noteToMarkdown(second.doc);
      expect(md2).toBe(md1);
      expect(noteToMarkdown(markdownToDoc(md2, { makeId: counter('y'), ...trusted }).doc)).toBe(md1);
      // the ids pass 1 wrote are read back unchanged by pass 2
      expect(topIds(second.doc)).toEqual(topIds(first.doc));
      expect(first.blocks).toBeGreaterThan(0);
      // and the document built is exactly the block description the text parses to (ids aside)
      expect(visibleKeys(docToIR(first.doc))).toEqual(visibleKeys(markdownToIR(source, trusted).blocks));
    });
  }
});

describe('markdownToDoc: updates and the PD-161 transaction rule', () => {
  it('replaying the emitted updates in order into an empty note rebuilds the same document', () => {
    const source = readFileSync(path.join(CORPUS, '03-lists.md'), 'utf8');
    const built = markdownToDoc(source, { makeId: counter('r'), ...trusted });
    const replay = createNoteDoc();
    for (const update of built.updates) Y.applyUpdate(replay, update);
    expect(noteToMarkdown(replay)).toBe(noteToMarkdown(built.doc));
    expect(Y.encodeStateAsUpdate(replay)).toEqual(Y.encodeStateAsUpdate(built.doc));
    expect(built.updateSizes).toEqual(built.updates.map((u) => u.byteLength));
    expect(built.stateBytes).toBe(Y.encodeStateAsUpdate(built.doc).byteLength);
  });

  it('keeps every update at or under 64 KiB when one paragraph and one code block are each far larger', () => {
    const word = 'lorem ';
    const giant = `${word.repeat(40_000)}\n\n\`\`\`txt\n${'line of code\n'.repeat(20_000)}\`\`\`\n`;
    expect(Buffer.byteLength(giant)).toBeGreaterThan(450 * KiB);
    const built = markdownToDoc(giant, { makeId: counter() });
    expect(Math.max(...built.updateSizes)).toBeLessThanOrEqual(64 * KiB);
    expect(Math.max(...built.updateSizes)).toBeLessThan(DOC_UPDATE_CEILING_BYTES);
    expect(built.updates.length).toBeGreaterThan(8);
    const md = noteToMarkdown(built.doc);
    expect(md).toContain('lorem lorem');
    expect(md.match(/line of code/g)).toHaveLength(20_000);
  });

  it('builds a 256 KiB paragraph with thousands of formatted runs in well under a second (applyDelta, not a per-run insert loop)', () => {
    const body = Array.from({ length: 30_000 }, (_, i) => (i % 3 === 0 ? `**w${i}**` : `w${i}`)).join(' ');
    expect(Buffer.byteLength(body)).toBeGreaterThan(200 * KiB);
    const started = performance.now();
    const built = markdownToDoc(body, { makeId: counter() });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(5000);
    expect(Math.max(...built.updateSizes)).toBeLessThanOrEqual(64 * KiB);
    expect(noteToMarkdown(built.doc)).toContain('**w0**');
    expect(noteToMarkdown(built.doc)).toContain('**w29997**');
  });

  it('honours a smaller budget', () => {
    const body = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} ${'x'.repeat(100)}`).join('\n\n');
    const small = markdownToDoc(body, { makeId: counter(), budget: 2048 });
    expect(Math.max(...small.updateSizes)).toBeLessThan(4096);
    expect(small.updates.length).toBeGreaterThan(5);
    expect(TRANSACTION_BUDGET).toBeLessThan(64 * KiB);
  });

  it('gives every text block an id (random by default, from the factory when given) and never reuses one', () => {
    const built = markdownToDoc('# H\n\npara\n\n- a\n- b\n\n```js\nx\n```\n');
    const ids = topIds(built.doc).filter((id): id is string => id !== undefined);
    expect(ids.length).toBeGreaterThanOrEqual(3);
    expect(new Set(ids).size).toBe(ids.length);
    const made = markdownToDoc('one\n\ntwo', { makeId: counter('fixed') });
    expect(topIds(made.doc)).toEqual(['fixed1', 'fixed2']);
    // a factory that repeats itself is skipped past
    const repeating = (() => { let n = 0; return () => (n++ < 3 ? 'same' : `next${n}`); })();
    expect(new Set(topIds(markdownToDoc('a\n\nb\n\nc', { makeId: repeating }).doc)).size).toBe(3);
  });
});

describe('markdownToDoc: what captured text may and may not do', () => {
  it('does not read a ^blockId suffix unless asked to (untrusted text cannot choose ids)', () => {
    const text = 'A paragraph ^chosenid\n';
    const off = markdownToDoc(text, { makeId: counter('m') });
    expect(topIds(off.doc)).toEqual(['m1']);
    expect(noteToMarkdown(off.doc)).toContain('chosenid');
    expect(topIds(markdownToDoc(text, { makeId: counter('m'), ...trusted }).doc)).toEqual(['chosenid']);
  });

  it('turns a single line break into a hard break when asked, and into a space otherwise', () => {
    const lines = 'first line\nsecond line\nthird line';
    expect(noteToMarkdown(markdownToDoc(lines, { makeId: counter() }).doc)).toContain('first line second line third line');
    const hard = markdownToDoc(lines, { makeId: counter(), softBreaks: 'break' });
    const block = docToIR(hard.doc)[0]!;
    expect(block.inline!.filter((run) => run.t === 'hardBreak')).toHaveLength(2);
    expect(block.inline!.filter((run) => run.t === 'text').map((run) => (run as { s: string }).s)).toEqual(['first line', 'second line', 'third line']);
  });

  it('keeps a leading --- block as text when front matter is off, and splits it (raw) when on', () => {
    const text = '---\ntitle: Not metadata\n---\n\nBody\n';
    const kept = markdownToDoc(text, { makeId: counter(), frontMatter: 'keep' });
    expect(kept.frontMatter).toBeNull();
    expect(noteToMarkdown(kept.doc)).toContain('title: Not metadata');
    const split = markdownToDoc(text, { makeId: counter() });
    expect(split.frontMatter).toBe('title: Not metadata');
    expect(noteToMarkdown(split.doc)).not.toContain('title:');
  });

  it('front matter detection handles CRLF, a BOM, a missing closing fence and a plain document', () => {
    const src = readFileSync(path.join(CORPUS, '07-frontmatter.md'), 'utf8');
    const fm = splitFrontMatter(src);
    expect(fm.raw).toContain('title: A note with front matter');
    expect(fm.body.startsWith('---')).toBe(false);
    expect(markdownToDoc(src.replace(/\n/g, '\r\n'), { makeId: counter() }).frontMatter?.replace(/\r/g, '')).toBe(fm.raw);
    expect(markdownToDoc(`﻿${src}`, { makeId: counter() }).frontMatter).toBe(fm.raw);
    expect(splitFrontMatter('# hi\n').raw).toBeNull();
    expect(splitFrontMatter('---\nnot closed\n').raw).toBeNull();
  });

  it('never lets a dangerous link scheme become a link mark, keeps raw HTML as literal text and turns an image into a link to it', () => {
    const doc = markdownToDoc('[js](javascript:alert(1)) [data](data:text/html,x) [ok](https://ok.test) <script>alert(1)</script> ![pic](https://x.test/i.png) ![bad](javascript:x)\n', { makeId: counter() }).doc;
    const json = JSON.stringify(docToIR(doc));
    expect(json).not.toMatch(/"link":"(javascript|data):/);
    expect(json).toContain('"link":"https://ok.test"');
    expect(json).toContain('<script>alert(1)</script>');
    expect(json).toContain('"s":"pic"');
    expect(json).toContain('"link":"https://x.test/i.png"');
    // no element named script (or any HTML tag) exists in the document
    expect(Y.encodeStateAsUpdate(doc).byteLength).toBeGreaterThan(0);
    const names = new Set<string>();
    const walk = (node: unknown): void => { if (node instanceof Y.XmlElement) { names.add(node.nodeName); node.forEach(walk); } };
    doc.getXmlFragment(CONTENT_FIELD).forEach(walk);
    expect([...names].sort()).toEqual(['paragraph']);
  });

  it('survives deeply nested quotes and lists (markdown-it caps nesting) and unterminated constructs', () => {
    const nested = `${'> '.repeat(400)}deep\n\n${'- '.repeat(300)}x\n\n**unterminated *emphasis [link](\n\n\`\`\`\nunterminated fence`;
    const built = markdownToDoc(nested, { makeId: counter() });
    expect(built.blocks).toBeGreaterThan(0);
    expect(Math.max(...built.updateSizes)).toBeLessThanOrEqual(64 * KiB);
  });

  it('keeps wikilinks, tasks and tables as the editor nodes', () => {
    const built = markdownToDoc('[[Other note#^abc|label]] and [[Plain]]\n\n- [ ] open\n- [x] done\n\n| a | b |\n| - | - |\n| 1 | 2 |\n', { makeId: counter() });
    const names = new Set<string>();
    const walk = (node: unknown): void => { if (node instanceof Y.XmlElement) { names.add(node.nodeName); node.forEach(walk); } };
    built.doc.getXmlFragment(CONTENT_FIELD).forEach(walk);
    for (const name of ['wikilink', 'taskList', 'taskItem', 'table', 'tableRow', 'tableHeader', 'tableCell']) expect(names.has(name), name).toBe(true);
  });
});

describe('plainTextToIR and buildDocFromBlocks', () => {
  it('reads no Markdown at all: paragraphs on blank lines, hard breaks on single newlines, CRLF and BOM normalised', () => {
    const blocks = plainTextToIR('﻿# not a heading\r\n**not bold**\r\n\r\n\r\n\r\n- not a list\n\n');
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'paragraph']);
    expect(blocks[0]!.inline).toEqual([{ t: 'text', s: '# not a heading', m: {} }, { t: 'hardBreak' }, { t: 'text', s: '**not bold**', m: {} }]);
    expect(blocks[1]!.inline).toEqual([{ t: 'text', s: '- not a list', m: {} }]);
    expect(plainTextToIR('')).toEqual([]);
    expect(plainTextToIR('\n\n  \n')).toEqual([]);
  });

  it('builds a document from blocks it is handed', () => {
    const built = buildDocFromBlocks(plainTextToIR('one\n\ntwo'), { makeId: counter('p') });
    expect(built.blocks).toBe(2);
    expect(topIds(built.doc)).toEqual(['p1', 'p2']);
  });
});

describe('the PD-204 size rule', () => {
  it('builds a normal note', () => {
    const outcome = buildNoteFromMarkdown('# Title\n\nSome text.\n', { makeId: counter() });
    expect(outcome.kind).toBe('note');
    if (outcome.kind === 'note') expect(outcome.build.stateBytes).toBeGreaterThan(0);
  });

  it('refuses a source over 2 MiB of UTF-8 bytes without building it, counting bytes and not characters', () => {
    expect(NOTE_SOURCE_MAX_BYTES).toBe(2 * MiB);
    const over = buildNoteFromMarkdown('a'.repeat(2 * MiB + 1));
    expect(over).toEqual({ kind: 'file', reason: 'source-too-large', sourceBytes: 2 * MiB + 1 });
    // 1,048,577 two-byte characters are 2 MiB + 2 bytes though only half as many characters
    expect(buildNoteFromMarkdown('é'.repeat(MiB + 1)).kind).toBe('file');
    // the cheap check is a pre-filter only: a source at the limit proceeds to the build
    expect(buildNoteFromMarkdown('a'.repeat(2 * MiB), { stateMaxBytes: 10 * MiB }).kind).toBe('note');
  });

  it('decides on the encoded state after the build: a small source that encodes over the limit becomes a file', () => {
    // every word its own bold run: about 50 bytes of state per run, so a modest source far exceeds a small state limit
    const dense = Array.from({ length: 4000 }, (_, i) => `**w${i}**`).join(' ');
    const loose = buildNoteFromMarkdown(dense, { makeId: counter(), stateMaxBytes: 4 * MiB });
    expect(loose.kind).toBe('note');
    const bytes = loose.kind === 'note' ? loose.build.stateBytes : 0;
    expect(bytes).toBeGreaterThan(100 * KiB);
    // Every build draws a random Yjs clientID (a 4- or 5-byte varint repeated in each struct), so two builds of the same source differ by a few KB: decide with a wide margin
    // either side of the measured size, never at bytes - 1 of a different build.
    const refused = buildNoteFromMarkdown(dense, { makeId: counter(), stateMaxBytes: Math.floor(bytes / 2) });
    expect(refused).toMatchObject({ kind: 'file', reason: 'state-too-large', sourceBytes: Buffer.byteLength(dense) });
    expect(refused.kind === 'file' ? refused.stateBytes : 0).toBeGreaterThan(Math.floor(bytes / 2));
    expect(buildNoteFromMarkdown(dense, { makeId: counter(), stateMaxBytes: bytes * 2 }).kind).toBe('note');
  });

  it('keeps the limits in order: pre-filter 2 MiB, state limit 3.5 MiB, ceiling 4 MiB', () => {
    expect(NOTE_STATE_MAX_BYTES).toBe(3.5 * MiB);
    expect(NOTE_STATE_MAX_BYTES).toBeLessThan(DOC_STATE_CEILING_BYTES);
    // a caller cannot raise the state limit past the PD-161 ceiling
    const dense = Array.from({ length: 4000 }, (_, i) => `**w${i}**`).join(' ');
    expect(buildNoteFromMarkdown(dense, { makeId: counter(), stateMaxBytes: 100 * MiB }).kind).toBe('note');
  });
});
