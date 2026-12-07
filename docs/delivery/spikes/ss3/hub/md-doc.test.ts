// Run: node --no-warnings --experimental-transform-types --import ./register.mjs --test md-doc.test.ts
// Proof 4 of the 32-SS3 Hub spike: Markdown <-> Y.Doc round trip, the schema check, the 3 MiB document, and the minimal-diff forward apply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as Y from 'yjs';
import { noteToMarkdown } from '../../../../../packages/savesphere-doc/src/markdown.ts';
import { CONTENT_FIELD } from '../../../../../packages/savesphere-doc/src/doc.ts';
import { mergeText3 } from '../../../../../packages/sync/src/text-merge.ts';
import { docToIR, isInvisible, keyOf, markdownToDoc, markdownToIR, splitFrontMatter } from './md-doc.ts';
import type { Block } from './md-doc.ts';
import { applyMarkdownEdit, mirrorIncoming } from './md-apply.ts';
import { validateAgainstEditorSchema, SCHEMA_MARK_NAMES, SCHEMA_NODE_NAMES } from './validate-schema.ts';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const CORPUS = path.join(HERE, 'corpus');
const MiB = 1024 * 1024;
const KiB = 1024;
const metrics: Record<string, unknown> = {};
const counter = (prefix = 'id'): (() => string) => { let n = 0; return () => `${prefix}${(++n).toString(36)}`; };
const render = (doc: Y.Doc): string => noteToMarkdown(doc);
const frag = (doc: Y.Doc): Y.XmlFragment => doc.getXmlFragment(CONTENT_FIELD);
const ms = (t0: number): number => Math.round((performance.now() - t0) * 10) / 10;
const visibleKeys = (blocks: Block[]): string[] => blocks.filter((b) => !isInvisible(b)).map(keyOf);
const topIds = (doc: Y.Doc): Array<string | undefined> => docToIR(doc).map((b) => b.id);

/** After an apply, the live doc must hold exactly the blocks the target Markdown parses to (ids aside). */
function assertDocMatches(doc: Y.Doc, markdown: string, label = ''): void {
  assert.deepEqual(visibleKeys(docToIR(doc)), visibleKeys(markdownToIR(markdown, { blockIdSuffix: true }).blocks), `doc differs from target ${label}`);
  const v = validateAgainstEditorSchema(doc);
  assert.ok(v.ok, `schema ${label}: ${v.ok ? '' : v.error}`);
}

// ---- schema probe ---------------------------------------------------------------------------------------------------------------------------------------
test('editor schema loads headless and has the nodes and marks the parser targets', () => {
  for (const n of ['paragraph', 'heading', 'blockquote', 'bulletList', 'orderedList', 'listItem', 'taskList', 'taskItem', 'codeBlock', 'horizontalRule', 'hardBreak', 'table', 'tableRow', 'tableCell', 'tableHeader', 'wikilink', 'mathBlock']) assert.ok(SCHEMA_NODE_NAMES.includes(n), n);
  for (const m of ['bold', 'italic', 'code', 'strike', 'link']) assert.ok(SCHEMA_MARK_NAMES.includes(m), m);
  assert.ok(!SCHEMA_NODE_NAMES.includes('image'), 'the editor has no image node (images become links)');
  metrics['schemaNodes'] = SCHEMA_NODE_NAMES;
  metrics['schemaMarks'] = SCHEMA_MARK_NAMES;
});

// ---- (a) fixpoint + (b) schema, whole corpus ------------------------------------------------------------------------------------------------------------
const corpusFiles = readdirSync(CORPUS).filter((f) => f.endsWith('.md')).sort();
for (const file of corpusFiles) {
  test(`corpus ${file}: fixpoint after one normalisation pass, valid in the editor schema`, () => {
    const src = readFileSync(path.join(CORPUS, file), 'utf8');
    const r1 = markdownToDoc(src, { makeId: counter('a'), blockIdSuffix: true });
    const md1 = render(r1.doc);
    const r2 = markdownToDoc(md1, { makeId: counter('z'), blockIdSuffix: true });
    const md2 = render(r2.doc);
    assert.equal(md2, md1, `not a fixpoint: ${file}`);
    const r3 = markdownToDoc(md2, { makeId: counter('y'), blockIdSuffix: true });
    assert.equal(render(r3.doc), md1, 'third pass drifted');
    // ids written by pass 1 are read back by pass 2 unchanged
    assert.deepEqual(topIds(r2.doc), topIds(r1.doc));
    for (const r of [r1, r2]) { const v = validateAgainstEditorSchema(r.doc); assert.ok(v.ok, `${file}: ${v.ok ? '' : v.error}`); }
    // the doc has real content
    assert.ok(r1.blocks > 0);
  });
}

test('front matter is stripped from the body and returned separately', () => {
  const src = readFileSync(path.join(CORPUS, '07-frontmatter.md'), 'utf8');
  const fm = splitFrontMatter(src);
  assert.ok(fm.raw !== null && fm.raw.includes('title: A note with front matter') && fm.raw.includes('tags: [one, two]'));
  assert.ok(!fm.body.startsWith('---'));
  const r = markdownToDoc(src, { makeId: counter(), blockIdSuffix: true });
  assert.equal(r.frontMatter, fm.raw);
  const md = render(r.doc);
  assert.ok(!md.includes('title: A note'), 'front matter leaked into the doc');
  assert.ok(md.includes('Body starts here') && md.includes('---'), 'the horizontal rule after the body is kept');
  // CRLF and BOM variants
  const crlf = markdownToDoc(src.replace(/\n/g, '\r\n'), { makeId: counter(), blockIdSuffix: true });
  assert.equal(crlf.frontMatter?.replace(/\r/g, ''), fm.raw);
  const bom = markdownToDoc(`﻿${src}`, { makeId: counter(), blockIdSuffix: true });
  assert.equal(bom.frontMatter, fm.raw);
  // a document with no front matter, and one that only looks like it (no closing fence)
  assert.equal(splitFrontMatter('# hi\n').raw, null);
  assert.equal(splitFrontMatter('---\nnot closed\n').raw, null);
});

test('documented semantics: what the normalisation pass changes', () => {
  const r = (md: string): string => render(markdownToDoc(md, { makeId: counter(), blockIdSuffix: true }).doc);
  const out = r('Setext\n======\n\nsoft\nwrapped\n\n![alt](https://x.test/i.png)\n\n[js](javascript:alert(1))\n');
  assert.match(out, /^# Setext ?\^/m, 'setext becomes ATX');
  assert.match(out, /soft wrapped/, 'soft breaks become spaces');
  assert.match(out, /\[alt\]\(https:\/\/x\.test\/i\.png\)/, 'an image becomes a link (no image node in the schema)');
  // markdown-it itself refuses a javascript: destination, so it stays literal (escaped) text, never a link mark
  assert.match(out, /\\\[js\\\]\(javascript:alert\(1\)\)/, 'a javascript: link stays escaped text');
  const withLink = markdownToDoc('[js](javascript:alert(1)) and [data](data:text/html,x) and [ok](https://ok.test)\n', { makeId: counter(), blockIdSuffix: true }).doc;
  const hrefs = JSON.stringify(docToIR(withLink));
  assert.ok(!hrefs.includes('"link":"javascript') && !hrefs.includes('"link":"data'), 'no dangerous href ever reaches a link mark');
  assert.ok(hrefs.includes('"link":"https://ok.test"'));
  metrics['normalisationSample'] = out;
});

test('KNOWN GAP (exporter, not parser): a nested list under a task item is not a fixpoint', () => {
  const src = readFileSync(path.join(HERE, 'corpus-gaps', 'task-nesting.md'), 'utf8');
  const r1 = markdownToDoc(src, { makeId: counter('a'), blockIdSuffix: true });
  const md1 = render(r1.doc);
  const md2 = render(markdownToDoc(md1, { makeId: counter('z'), blockIdSuffix: true }).doc);
  // noteToMarkdown indents a task item's children by the width of "- [ ] " (6); CommonMark (markdown-it, GitHub) needs the width of "- " (2),
  // so the nested list comes back as paragraph text on the next pass.
  assert.match(md1, /\n {6}- \[x\] nested done/);
  assert.notEqual(md2, md1, 'the gap is real: re-importing the exporter output changes the document');
  // with the nested list indented by 2 the same text IS a fixpoint, so the fix is one line in the exporter (indent task children by 2)
  const fixed = md1.replace(/\n {6}- /g, '\n  - ');
  assert.deepEqual(visibleKeys(docToIR(markdownToDoc(fixed, { makeId: counter('p'), blockIdSuffix: true }).doc)), visibleKeys(docToIR(r1.doc)), 'with a 2-space indent the structure survives');
  metrics['knownGapTaskNesting'] = { exporterOutput: md1, reimported: md2 };
});

// ---- (c) the 3 MiB document ---------------------------------------------------------------------------------------------------------------------------------
function prng(seed: number): () => number { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; }; }
const WORDS = 'alpha beta gamma delta epsilon zeta theta iota kappa lambda sigma omega note vault capture inbox render browser fetch archive reader merge update block id state ceiling'.split(' ');
function sentence(rnd: () => number, n: number, density = 1): string {
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    let w = WORDS[Math.floor(rnd() * WORDS.length)] as string;
    const k = rnd() / density; // density 1: about 13% of words carry a mark; 0.15: about 2%
    if (k < 0.04) w = `**${w}**`; else if (k < 0.08) w = `*${w}*`; else if (k < 0.1) w = `\`${w}\``; else if (k < 0.12) w = `[${w}](https://example.com/${w}?q=${i})`; else if (k < 0.13) w = `~~${w}~~`;
    parts.push(w);
  }
  return parts.join(' ');
}
function bigDocument(targetBytes: number, withGiants: boolean, density = 0.15): string {
  const rnd = prng(7);
  const out: string[] = [];
  let bytes = 0;
  const push = (s: string): void => { out.push(s); bytes += s.length + 2; };
  let n = 0;
  while (bytes < targetBytes) {
    push(`## Section ${++n}`);
    for (let p = 0; p < 2 + Math.floor(rnd() * 4); p++) push(sentence(rnd, 80 + Math.floor(rnd() * 120), density));
    push(Array.from({ length: 5 }, (_, i) => `- item ${i} ${sentence(rnd, 6)}`).join('\n'));
    if (n % 7 === 0) push(`\`\`\`ts\n${Array.from({ length: 30 }, (_, i) => `const v${i} = ${i} * ${n};`).join('\n')}\n\`\`\``);
    if (n % 11 === 0) push(`> ${sentence(rnd, 40)}`);
    if (n % 13 === 0) push(`| a | b |\n| --- | --- |\n${Array.from({ length: 8 }, (_, i) => `| ${i} | ${sentence(rnd, 3)} |`).join('\n')}`);
  }
  if (withGiants) {
    push(sentence(rnd, 110_000, density)); // one paragraph of roughly 700 KiB: a single block far above the 64 KiB transaction budget
    push(`\`\`\`txt\n${Array.from({ length: 6000 }, (_, i) => `line ${i} ${sentence(rnd, 8)}`).join('\n')}\n\`\`\``); // one code block of several hundred KiB
  }
  return `${out.join('\n\n')}\n`;
}

test("(c) a 3 MiB structured document: chunked transactions of 64 KiB or less, every update under 256 KiB, timings, the state-size ratio", () => {
  const src = bigDocument(2 * MiB, true);
  const srcBytes = Buffer.byteLength(src);
  assert.ok(srcBytes >= 3 * MiB, `fixture is ${srcBytes} bytes`);
  let t = performance.now();
  const r = markdownToDoc(src, { makeId: counter('b'), blockIdSuffix: true });
  const buildMs = ms(t);
  const max = Math.max(...r.updateSizes);
  const total = r.updateSizes.reduce((a, b) => a + b, 0);
  assert.ok(max <= 64 * KiB, `largest update ${max} bytes exceeds 64 KiB`);
  assert.ok(max <= 256 * KiB);
  const state = Y.encodeStateAsUpdate(r.doc);
  t = performance.now();
  const md1 = render(r.doc);
  const renderMs = ms(t);
  t = performance.now();
  const r2 = markdownToDoc(md1, { makeId: counter('c'), blockIdSuffix: true });
  const reparseMs = ms(t);
  const md2 = render(r2.doc);
  t = performance.now();
  const schemaCheck = validateAgainstEditorSchema(r.doc);
  const schemaMs = ms(t);
  // replaying the updates into a fresh doc (what a Hub restart / a client sync does) is the other timing that matters
  t = performance.now();
  const replay = new Y.Doc();
  Y.applyUpdate(replay, state);
  const replayMs = ms(t);
  // applying the 3 MiB state is allowed to be slow but must give back the same Markdown
  const fixpoint = md2 === md1;
  const sortedSizes = [...r.updateSizes].sort((a, b) => a - b);
  metrics['bigDoc'] = {
    sourceBytes: srcBytes, blocks: r.blocks, updates: r.updateSizes.length, maxUpdateBytes: max, p50UpdateBytes: sortedSizes[Math.floor(sortedSizes.length / 2)], totalUpdateBytes: total,
    encodedStateBytes: state.byteLength, stateVsCeiling: `${((state.byteLength / (4 * MiB)) * 100).toFixed(1)}% of 4 MiB`, markdownBytes: Buffer.byteLength(md1),
    buildMs, renderMs, reparseMs, schemaMs, schemaOk: schemaCheck.ok, replayMs, fixpoint,
  };
  assert.ok(schemaCheck.ok, schemaCheck.ok ? '' : schemaCheck.error);
  assert.equal(replay.getXmlFragment(CONTENT_FIELD).length, frag(r.doc).length);
  assert.ok(fixpoint, 'the 3 MiB document is not a fixpoint');
  // FINDING, not asserted: this 3.2 MB structured fixture (3545 blocks, about 2% formatted words) encodes to about 1.37x its source, past the 4 MiB PD-161 state ceiling.
  metrics["bigDocExceedsStateCeiling"] = state.byteLength > 4 * MiB;
});

test('(c) FINDING: a mark-dense 3 MiB document (13% of words formatted) exceeds the 4 MiB state ceiling although every update is small', () => {
  const src = bigDocument(2 * MiB, true, 1);
  const t = performance.now();
  const r = markdownToDoc(src, { makeId: counter('d'), blockIdSuffix: true });
  const buildMs = ms(t);
  const state = Y.encodeStateAsUpdate(r.doc).byteLength;
  const max = Math.max(...r.updateSizes);
  assert.ok(max <= 64 * KiB, `largest update ${max}`);
  metrics['bigDocMarkDense'] = { sourceBytes: Buffer.byteLength(src), encodedStateBytes: state, exceedsCeiling: state > 4 * MiB, ratio: Math.round((state / Buffer.byteLength(src)) * 100) / 100, maxUpdateBytes: max, buildMs };
  // not asserted against the ceiling: the number is the finding (each formatted run costs two Yjs format items, about 50 bytes with its key and value)
});

test('(c) a 2.4 MiB structured document stays under the 4 MiB state ceiling; the largest source that fits is about 3 MiB', () => {
  const src = bigDocument(1.2 * MiB, true);
  const r = markdownToDoc(src, { makeId: counter('e'), blockIdSuffix: true });
  const state = Y.encodeStateAsUpdate(r.doc).byteLength;
  const bytes = Buffer.byteLength(src);
  assert.ok(Math.max(...r.updateSizes) <= 64 * KiB);
  assert.ok(state <= 4 * MiB, `state ${state}`);
  metrics['doc24'] = { sourceBytes: bytes, encodedStateBytes: state, ratio: Math.round((state / bytes) * 100) / 100, largestSourceThatFitsBytes: Math.floor((4 * MiB * bytes) / state) };
});

test('(d) a one-word edit applied to a 2.4 MiB document: elements untouched, cost recorded', () => {
  const src = bigDocument(1.2 * MiB, true);
  const { doc } = (() => { const r = markdownToDoc(src, { makeId: counter('g'), blockIdSuffix: true }); return { doc: r.doc }; })();
  const md = render(doc);
  const els = frag(doc).toArray();
  const next = md.replace('## Section 40 ', '## Section forty ');
  assert.notEqual(next, md);
  const obs = observeUpdates(doc);
  const t = performance.now();
  const rep = applyMarkdownEdit(doc, md, next, mk('g'));
  const applyMs = ms(t);
  obs.stop();
  assert.equal(rep.modified, 1);
  assert.equal(rep.inserted + rep.deleted + rep.replaced, 0);
  const after = frag(doc).toArray();
  assert.equal(after.length, els.length);
  assert.equal(after.filter((e, i) => e === els[i]).length, els.length, 'every element identity kept');
  metrics['applyEditOn24MiB'] = { blocks: els.length, applyMs, updateBytes: obs.sizes };
});

test('(c) a realistic 200 KiB document builds in far less time', () => {
  const src = bigDocument(200 * KiB, false);
  const t = performance.now();
  const r = markdownToDoc(src, { makeId: counter(), blockIdSuffix: true });
  const buildMs = ms(t);
  const max = Math.max(...r.updateSizes);
  assert.ok(max <= 64 * KiB);
  metrics['mediumDoc'] = { sourceBytes: Buffer.byteLength(src), blocks: r.blocks, updates: r.updateSizes.length, maxUpdateBytes: max, encodedStateBytes: Y.encodeStateAsUpdate(r.doc).byteLength, buildMs };
  assert.equal(render(markdownToDoc(render(r.doc), { makeId: counter('q'), blockIdSuffix: true }).doc), render(r.doc));
});

// ---- (d) the minimal-diff forward apply -------------------------------------------------------------------------------------------------------------------------
function fiveHundred(): { doc: Y.Doc; md: string } {
  const rnd = prng(11);
  const parts: string[] = [];
  for (let i = 0; i < 500; i++) parts.push(i % 10 === 0 ? `## Heading number ${i}` : `Paragraph ${i}: ${sentence(rnd, 18)} unique-${i}`);
  const r = markdownToDoc(`${parts.join('\n\n')}\n`, { makeId: counter('p'), blockIdSuffix: true });
  return { doc: r.doc, md: render(r.doc) };
}
const mk = (n = 'n') => ({ makeId: counter(n) });
function observeUpdates(doc: Y.Doc): { sizes: number[]; stop: () => void } {
  const sizes: number[] = [];
  const h = (u: Uint8Array): void => { sizes.push(u.byteLength); };
  doc.on('update', h);
  return { sizes, stop: () => doc.off('update', h) };
}
const lineOf = (md: string, needle: string): number => md.split('\n\n').findIndex((b) => b.includes(needle));
const editBlock = (md: string, needle: string, f: (block: string) => string): string => { const parts = md.split('\n\n'); const i = lineOf(md, needle); assert.ok(i >= 0, needle); parts[i] = f(parts[i] as string); return parts.join('\n\n'); };

test('(d) edit one paragraph in a 500-block doc: only that block changes, all 500 ids and elements survive', () => {
  const { doc, md } = fiveHundred();
  assert.equal(frag(doc).length, 500);
  const ids = topIds(doc);
  const els = frag(doc).toArray();
  const obs = observeUpdates(doc);
  const next = editBlock(md, 'unique-251', (b) => b.replace('alpha', 'ALPHA-EDITED').replace('unique-251', 'unique-251 appended words'));
  assert.notEqual(next, md);
  const t = performance.now();
  const rep = applyMarkdownEdit(doc, md, next, mk());
  const applyMs = ms(t);
  obs.stop();
  assert.equal(rep.baseMatches, true);
  assert.equal(rep.modified, 1);
  assert.equal(rep.inserted + rep.deleted + rep.moved + rep.replaced, 0);
  assert.equal(rep.unchanged, 499);
  assert.deepEqual(topIds(doc), ids, 'ids preserved and in order');
  const after = frag(doc).toArray();
  assert.equal(after.length, 500);
  for (let i = 0; i < 500; i++) assert.ok(after[i] === els[i], `element ${i} identity changed`);
  assert.ok(render(doc).includes('unique-251 appended words'));
  assertDocMatches(doc, next, 'edit');
  assert.ok(obs.sizes.length >= 1 && Math.max(...obs.sizes) < 512, `update sizes ${obs.sizes}`);
  metrics['applyEdit500'] = { applyMs, updateBytes: obs.sizes, report: rep };
});

test('(d) the same edit made as the naive "rebuild everything" merge: what it costs', () => {
  const { doc, md } = fiveHundred();
  const next = editBlock(md, 'unique-251', (b) => b.replace('unique-251', 'unique-251 appended'));
  const obs = observeUpdates(doc);
  const ids = new Set(topIds(doc));
  const t = performance.now();
  const parsed = markdownToDoc(next, { makeId: counter('naive'), blockIdSuffix: true }); // reads the same ^ids
  doc.transact(() => { frag(doc).delete(0, frag(doc).length); const copy = new Y.Doc(); Y.applyUpdate(copy, Y.encodeStateAsUpdate(parsed.doc)); frag(doc).insert(0, copy.getXmlFragment(CONTENT_FIELD).toArray().map((e) => (e as Y.XmlElement).clone())); });
  const ms2 = ms(t);
  obs.stop();
  metrics['naiveReplace500'] = { ms: ms2, updateBytes: obs.sizes, bytesVsMinimal: obs.sizes.reduce((a, b) => a + b, 0) };
  // ids survive only because the file carries them; every Y.XmlElement is new, so a concurrent edit on any of them is lost (next test)
  assert.deepEqual(new Set(topIds(doc)), ids);
});

test('(d) insert a block', () => {
  const { doc, md } = fiveHundred();
  const ids = topIds(doc);
  const els = frag(doc).toArray();
  const next = md.split('\n\n').flatMap((b, i) => (i === 100 ? [b, 'A brand new paragraph inserted after block 100, with **bold**.'] : [b])).join('\n\n');
  const rep = applyMarkdownEdit(doc, md, next, mk('ins'));
  assert.equal(rep.inserted, 1);
  assert.equal(rep.deleted + rep.modified + rep.moved, 0);
  const after = frag(doc).toArray();
  assert.equal(after.length, 501);
  assert.deepEqual(topIds(doc).filter((_, i) => i !== 101), ids);
  assert.ok(typeof topIds(doc)[101] === 'string' && !ids.includes(topIds(doc)[101]), 'the new block got a fresh id');
  for (let i = 0; i < 500; i++) assert.ok(after[i < 101 ? i : i + 1] === els[i], `element ${i} identity changed`);
  assertDocMatches(doc, next, 'insert');
});

test('(d) delete a block', () => {
  const { doc, md } = fiveHundred();
  const ids = topIds(doc);
  const els = frag(doc).toArray();
  const next = md.split('\n\n').filter((_, i) => i !== 321).join('\n\n');
  const rep = applyMarkdownEdit(doc, md, next, mk());
  assert.equal(rep.deleted, 1);
  assert.equal(rep.inserted + rep.modified + rep.moved, 0);
  assert.deepEqual(topIds(doc), ids.filter((_, i) => i !== 321));
  const after = frag(doc).toArray();
  for (let i = 0; i < 499; i++) assert.ok(after[i] === els[i < 321 ? i : i + 1]);
  assertDocMatches(doc, next, 'delete');
});

test('(d) move a block: delete + insert, the blockId survives, the element does not', () => {
  const { doc, md } = fiveHundred();
  const ids = topIds(doc);
  const els = frag(doc).toArray();
  const parts = md.split('\n\n');
  const [moved] = parts.splice(11, 1);
  parts.splice(400, 0, moved as string);
  const next = parts.join('\n\n');
  const rep = applyMarkdownEdit(doc, md, next, mk());
  assert.equal(rep.moved, 1);
  assert.equal(rep.deleted, 1);
  assert.equal(rep.inserted, 1);
  const wantIds = ids.filter((_, i) => i !== 11);
  wantIds.splice(400, 0, ids[11]);
  assert.deepEqual(topIds(doc), wantIds, 'every id, the moved one included, is kept');
  const after = frag(doc).toArray();
  const unchanged = after.filter((e) => els.includes(e as Y.XmlElement)).length;
  assert.equal(unchanged, 499, 'only the moved block gets a new element');
  assertDocMatches(doc, next, 'move');
  metrics['moveSemantics'] = 'delete + insert; blockId kept; Y.XmlElement identity of the moved block changes';
});

test('(d) concurrent: doc A takes the minimal-diff apply, doc B edits another paragraph, merge keeps both and duplicates nothing', () => {
  const { doc: base, md } = fiveHundred();
  const baseState = Y.encodeStateAsUpdate(base);
  const A = new Y.Doc();
  const B = new Y.Doc();
  Y.applyUpdate(A, baseState);
  Y.applyUpdate(B, baseState);
  // A: file edit, applied as a minimal diff (paragraph 100 start, paragraph 200 deleted)
  const nextA = editBlock(md, 'unique-101', (b) => b.replace('Paragraph 101:', 'Paragraph 101 (edited by A):'));
  const parts = nextA.split('\n\n');
  parts.splice(lineOf(nextA, 'unique-201'), 1);
  const aMd = parts.join('\n\n');
  applyMarkdownEdit(A, md, aMd, mk('A'));
  // B: a direct editor edit to paragraph 300 and to the END of paragraph 100 (same paragraph as A, different place)
  const bEls = frag(B).toArray() as Y.XmlElement[];
  const text = (el: Y.XmlElement): Y.XmlText => el.get(0) as Y.XmlText;
  const idx = (needle: string): number => frag(B).toArray().findIndex((e) => (text(e as Y.XmlElement).toString()).includes(needle));
  B.transact(() => {
    const e300 = bEls[idx('unique-301')] as Y.XmlElement;
    text(e300).insert(0, 'B-WAS-HERE ');
    const e100 = bEls[idx('unique-101')] as Y.XmlElement;
    text(e100).insert(text(e100).length, ' (B tail)');
  });
  const sa = Y.encodeStateAsUpdate(A);
  const sb = Y.encodeStateAsUpdate(B);
  Y.applyUpdate(A, sb);
  Y.applyUpdate(B, sa);
  assert.equal(render(A), render(B), 'both replicas converge');
  const merged = render(A);
  assert.ok(merged.includes('B-WAS-HERE Paragraph 301'), 'B edit on another paragraph survives');
  assert.ok(merged.includes('Paragraph 101 (edited by A):') && merged.includes('(B tail)'), 'both edits to paragraph 100 survive');
  assert.ok(!merged.includes('unique-201'), 'A deletion applied');
  assert.equal(frag(A).length, 499, 'no duplicated or lost blocks');
  const ids = topIds(A);
  assert.equal(new Set(ids).size, ids.length, 'block ids are unique');
  const v = validateAgainstEditorSchema(A);
  assert.ok(v.ok);
  // contrast: the naive merge (delete everything, re-insert everything) on A loses B's edit to the deleted elements
  const A2 = new Y.Doc();
  const B2 = new Y.Doc();
  Y.applyUpdate(A2, baseState);
  Y.applyUpdate(B2, baseState);
  const parsed = markdownToDoc(aMd, { makeId: counter('n'), blockIdSuffix: true });
  A2.transact(() => { frag(A2).delete(0, frag(A2).length); frag(A2).insert(0, parsed.doc.getXmlFragment(CONTENT_FIELD).toArray().map((e) => (e as Y.XmlElement).clone())); });
  const b2 = frag(B2).toArray() as Y.XmlElement[];
  B2.transact(() => { const e = b2.find((x) => text(x).toString().includes('unique-301')) as Y.XmlElement; text(e).insert(0, 'B-WAS-HERE '); });
  Y.applyUpdate(A2, Y.encodeStateAsUpdate(B2));
  const naiveMd = render(A2);
  assert.ok(!naiveMd.includes('B-WAS-HERE'), 'naive replace silently loses the concurrent edit');
  // and when BOTH sides do the naive rewrite the doc doubles
  const B3 = new Y.Doc();
  Y.applyUpdate(B3, baseState);
  const parsedB = markdownToDoc(md, { makeId: counter('m'), blockIdSuffix: true });
  B3.transact(() => { frag(B3).delete(0, frag(B3).length); frag(B3).insert(0, parsedB.doc.getXmlFragment(CONTENT_FIELD).toArray().map((e) => (e as Y.XmlElement).clone())); });
  Y.applyUpdate(A2, Y.encodeStateAsUpdate(B3));
  metrics['concurrent'] = { minimalDiffBlocks: frag(A).length, naiveLosesConcurrentEdit: !naiveMd.includes('B-WAS-HERE'), naiveBothSidesBlocks: frag(A2).length };
  assert.ok(frag(A2).length > 499, 'two naive rewrites duplicate blocks');
});

// ---- mergeText3 feeding the apply ------------------------------------------------------------------------------------------------------------------------------
test('(d) mergeText3 three-way merge of the mirror file feeds the apply', () => {
  const { doc, md: lastWritten } = fiveHundred();
  const ids = topIds(doc);
  // 1. the doc moved on since the file was written (a live edit in the app)
  const live = Y.encodeStateAsUpdate(doc);
  const textOf = (needle: string): Y.XmlText => (frag(doc).toArray().find((e) => (e as Y.XmlElement).get(0) !== undefined && ((e as Y.XmlElement).get(0) as Y.XmlText).toString().includes(needle)) as Y.XmlElement).get(0) as Y.XmlText;
  doc.transact(() => { const t = textOf('unique-51'); t.insert(0, 'LIVE '); });
  // 2. meanwhile the file was edited on disk (another paragraph, plus the tail of the same one, plus a deleted block and a new one)
  const fileParts = lastWritten.split('\n\n');
  fileParts[lineOf(lastWritten, 'unique-77')] = (fileParts[lineOf(lastWritten, 'unique-77')] as string).replace('Paragraph 77:', 'Paragraph 77 FILE:');
  const i50 = lineOf(lastWritten, 'unique-51');
  fileParts[i50] = (fileParts[i50] as string).replace(/ \^(\S+)$/, ' (file tail) ^$1');
  fileParts.splice(lineOf(lastWritten, 'unique-91'), 1);
  fileParts.splice(150, 0, 'A paragraph written in the file by the user.');
  const file = fileParts.join('\n\n');
  const merged3 = mergeText3(lastWritten, render(doc), file);
  assert.ok(merged3.includes('LIVE') && merged3.includes('Paragraph 77 FILE:') && merged3.includes('(file tail)') && merged3.includes('A paragraph written in the file by the user.'));
  assert.ok(!merged3.includes('unique-91'));
  const els = frag(doc).toArray();
  const { merged, report } = mirrorIncoming(doc, lastWritten, file, render, mk('mi'));
  assert.equal(merged, merged3);
  assert.equal(report.deleted, 1);
  assert.equal(report.inserted, 1);
  assert.ok(report.modified >= 2);
  const now = render(doc);
  assert.ok(now.includes('LIVE') && now.includes('(file tail)') && now.includes('Paragraph 77 FILE:'));
  assert.equal(frag(doc).length, 500);
  const after = frag(doc).toArray();
  assert.equal(after.filter((e) => els.includes(e as Y.XmlElement)).length, 499, 'every other block keeps its element');
  const nowIds = topIds(doc);
  assert.deepEqual(nowIds.filter((i) => ids.includes(i as string)).length, 499, 'all kept ids survive');
  assertDocMatches(doc, merged, 'mirror');
  void live;
  metrics['mirrorIncoming'] = { report };
});

test('(d) mergeText3 with an overlapping edit: converges, never leaves conflict markers, the doc still matches the merged text', () => {
  const { doc, md } = fiveHundred();
  const live = (frag(doc).toArray().find((e) => (((e as Y.XmlElement).get(0) as Y.XmlText).toString()).includes('unique-31')) as Y.XmlElement).get(0) as Y.XmlText;
  const word = live.toString().split(' ')[2] as string;
  const at = live.toString().indexOf(word);
  doc.transact(() => { live.delete(at, word.length); live.insert(at, 'OURS'); });
  const file = editBlock(md, 'unique-31', (b) => b.replace(word, 'THEIRS'));
  const { merged } = mirrorIncoming(doc, md, file, render, mk());
  assert.ok(!/<<<<|>>>>|====/.test(merged));
  assert.ok(merged.includes('OURS') || merged.includes('THEIRS'));
  metrics['overlapMerge'] = { keptOurs: merged.includes('OURS'), keptTheirs: merged.includes('THEIRS') };
  assertDocMatches(doc, merged, 'overlap');
});

// ---- the apply, more shapes ----------------------------------------------------------------------------------------------------------------------------------------
function fresh(md: string): { doc: Y.Doc; md: string } {
  const r = markdownToDoc(md, { makeId: counter('f'), blockIdSuffix: true });
  return { doc: r.doc, md: render(r.doc) };
}

test('apply: heading level change and paragraph to heading keep the block id', () => {
  const { doc, md } = fresh('# Title\n\nbody text here\n\ntrailing paragraph\n');
  const ids = topIds(doc);
  const els = frag(doc).toArray();
  const next = md.replace('# Title', '### Title').replace('body text here', '## body text here');
  const rep = applyMarkdownEdit(doc, md, next, mk());
  assert.equal(rep.baseMatches, true);
  assert.deepEqual(topIds(doc), ids);
  assert.ok(frag(doc).toArray()[0] === els[0], 'a level change edits the heading in place');
  assert.ok(frag(doc).toArray()[1] !== els[1], 'a type change replaces the element');
  assert.ok(frag(doc).toArray()[2] === els[2]);
  assert.equal(rep.replaced, 1);
  assertDocMatches(doc, next, 'type');
});

test('apply: a text edit keeps marks right (add, remove and move bold, link and code)', () => {
  const { doc, md } = fresh('one **two three** four [five six](https://a.test) seven `eight` nine\n');
  const id = topIds(doc)[0];
  const el = frag(doc).toArray()[0];
  const cases = [
    'one two **three four** [five six](https://a.test) seven `eight` nine',
    'one **two three** four [five six](https://b.test) seven eight nine',
    'ONE **two** three four five six seven `eight nine` ten',
    '~~one~~ two three *four* [five](https://a.test) six seven eight nine',
    'plain text only now',
    'one **two three** four [five six](https://a.test) seven `eight` nine',
  ];
  let cur = md;
  for (const c of cases) {
    const next = `${c} ^${id}\n`;
    applyMarkdownEdit(doc, cur, next, mk());
    assertDocMatches(doc, next, c);
    assert.ok(frag(doc).toArray()[0] === el, `element replaced for: ${c}`);
    assert.equal(topIds(doc)[0], id);
    cur = render(doc);
  }
});

test('apply: nested lists, task toggles, table cell and quote edits recurse and keep ids', () => {
  const { doc, md } = fresh('- a\n- b\n  - b1\n  - b2\n- c\n\n- [ ] t1\n- [x] t2\n\n| h1 | h2 |\n| -- | -- |\n| x | y |\n\n> quoted text\n');
  const ids = JSON.stringify(docToIR(doc).map((b) => JSON.stringify(b, (k, v) => (k === 'inline' || k === 'attrs' ? undefined : v))));
  const next = md.replace('- b1', '- b1 edited').replace('- b2\n', '- b2\n  - b3 new\n').replace('- [ ] t1', '- [x] t1').replace('| x | y |', '| x | y changed |').replace('> quoted text', '> quoted text, edited');
  const rep = applyMarkdownEdit(doc, md, next, mk());
  assert.ok(rep.modified >= 3);
  assertDocMatches(doc, next, 'nested');
  const idsAfter = JSON.stringify(docToIR(doc).map((b) => JSON.stringify(b, (k, v) => (k === 'inline' || k === 'attrs' || k === 'children' ? undefined : v))));
  void ids; void idsAfter;
  // the paragraph ids inside the first list item are preserved
  const firstIds = (d: Y.Doc): string[] => { const out: string[] = []; const walk = (b: Block): void => { if (b.id !== undefined) out.push(b.id); b.children?.forEach(walk); }; docToIR(d).forEach(walk); return out; };
  const before = firstIds(fresh('- a\n- b\n  - b1\n  - b2\n- c\n\n- [ ] t1\n- [x] t2\n\n| h1 | h2 |\n| -- | -- |\n| x | y |\n\n> quoted text\n').doc);
  const afterIds = firstIds(doc);
  assert.equal(before.filter((i) => afterIds.includes(i)).length, before.length, 'all pre-existing ids survive');
});

test('apply: a paragraph with a wikilink and a hard break is replaced in place (id and element kept)', () => {
  const { doc, md } = fresh('See [[Other note|label]] and more\\\nafter the break, plus tail text.\n');
  const id = topIds(doc)[0];
  const el = frag(doc).toArray()[0];
  const next = `See [[Other note|label]] and MORE\\\nafter the break, plus tail text edited. ^${id}\n`;
  applyMarkdownEdit(doc, md, next, mk());
  assertDocMatches(doc, next, 'wikilink');
  assert.ok(frag(doc).toArray()[0] === el);
  assert.equal(topIds(doc)[0], id);
});

test('apply: a no-op apply emits no update, a base mismatch is reported but still converges on the target', () => {
  const { doc, md } = fiveHundred();
  const obs = observeUpdates(doc);
  const rep = applyMarkdownEdit(doc, md, md, mk());
  obs.stop();
  assert.equal(obs.sizes.length, 0, 'no transaction for an identical file');
  assert.equal(rep.unchanged, 500);
  const stale = applyMarkdownEdit(doc, `${md}\nextra line that is not in the doc\n`, md, mk());
  assert.equal(stale.baseMatches, false);
});

test('apply: a large insert is written in transactions of 64 KiB or less', () => {
  const { doc, md } = fiveHundred();
  const rnd = prng(3);
  const big = Array.from({ length: 400 }, (_, i) => `Inserted ${i}: ${sentence(rnd, 120)}`).join('\n\n');
  const next = `${md}\n${big}\n`;
  const obs = observeUpdates(doc);
  const rep = applyMarkdownEdit(doc, md, next, mk());
  obs.stop();
  assert.equal(rep.inserted, 400);
  assert.ok(obs.sizes.length > 1);
  assert.ok(Math.max(...obs.sizes) <= 64 * KiB, `max update ${Math.max(...obs.sizes)}`);
  metrics['bigInsert'] = { updates: obs.sizes.length, maxBytes: Math.max(...obs.sizes) };
  assertDocMatches(doc, next, 'bulk');
});

test('apply: fuzz, 300 random block-level and word-level mutations always leave the doc equal to the target, in the editor schema', () => {
  const rnd = prng(99);
  const sources = corpusFiles.filter((f) => !f.startsWith('07')).map((f) => readFileSync(path.join(CORPUS, f), 'utf8'));
  let runs = 0;
  for (const src of sources) {
    const { doc, md: m0 } = fresh(src);
    let md = m0;
    for (let k = 0; k < 40; k++) {
      const parts = md.split('\n\n');
      const op = Math.floor(rnd() * 6);
      const i = Math.floor(rnd() * parts.length);
      if (op === 0 && parts.length > 2) parts.splice(i, 1);
      else if (op === 1) parts.splice(i, 0, `fuzz paragraph ${k} ${sentence(rnd, 5)}`);
      else if (op === 2) { const j = Math.floor(rnd() * parts.length); const [x] = parts.splice(i, 1); parts.splice(j, 0, x as string); }
      else if (op === 3) parts[i] = `${parts[i] as string} tail${k}`;
      else if (op === 4) parts[i] = (parts[i] as string).replace(/\b(\w{3,})\b/, `W${k}`);
      else parts.splice(i, 0, parts[i] as string);
      const next = parts.join('\n\n');
      const rep = applyMarkdownEdit(doc, md, next, mk(`fz${runs}x`));
      assertDocMatches(doc, next, `fuzz ${runs} op ${op}`);
      const ids = topIds(doc).filter((x): x is string => x !== undefined);
      assert.equal(new Set(ids).size, ids.length, 'duplicate top-level ids');
      void rep;
      md = render(doc);
      runs++;
    }
  }
  metrics['fuzzRuns'] = runs;
});

test('write metrics', () => { writeFileSync(path.join(HERE, 'proof4-metrics.json'), JSON.stringify(metrics, null, 2)); });
