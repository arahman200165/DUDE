import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import {
  blobLinksToMirrorPaths, composeMirrorFile, decideMirrorMerge, emitMirrorFrontMatter, frontMatterToOps, mirrorPathsToBlobLinks, parseMirrorFrontMatter, planMirrorLayout, splitMirrorFile,
} from '@dude-devtools/savesphere';
import { mergeText3 } from '@dude-devtools/sync';
import { CONTENT_FIELD } from './doc.js';
import { noteToMarkdown } from './markdown.js';
import { applyMarkdownEdit } from './markdown-apply.js';
import { docToIR, isInvisible, keyOf, markdownToDoc, markdownToIR } from './markdown-to-doc.js';

/**
 * The outgoing and incoming halves of the mirror put together the way Milestones 919 (part B) and 920 will: the renderer serializes the document with `noteToMarkdown`, the file is composed with
 * its raw front matter and attachment links, an external edit comes back through `decideMirrorMerge` (with `mergeText3`) and `applyMarkdownEdit`. This spec pins that the pieces fit.
 */
const ID = '01926b8e-1234-7abc-8def-0123456789ab';
const SHA = 'a'.repeat(64);
const counter = (prefix: string): (() => string) => { let n = 0; return () => `${prefix}${(++n).toString(36)}`; };
const trusted = { blockIdSuffix: true } as const;
const visibleKeys = (doc: Y.Doc): string[] => docToIR(doc).filter((b) => !isInvisible(b)).map(keyOf);

const SOURCE = [
  '# Project notes',
  'The quick brown fox jumps over the lazy dog near the old river bank today.',
  'Look at [image: diagram](/api/v1/savesphere/blobs/' + SHA + ') for the layout.',
  '- first\n- second\n  - nested',
  '* [ ] todo\n* [x] done',
  'Last paragraph here.',
].join('\n\n') + '\n';

function noteDoc(): Y.Doc {
  return markdownToDoc(SOURCE, { makeId: counter('n'), ...trusted }).doc;
}

const attachments = [{ sha256: SHA, path: '_attachments/aaaaaaaa-diagram.png' }];
const directory = 'Work/Projects';

/** What main writes: raw front matter composed with the body whose blob links point at the attachment files. */
function writeFile(doc: Y.Doc, previousRaw: string | null): { file: string; body: string; raw: string } {
  const raw = emitMirrorFrontMatter({ savesphereId: ID, type: 'note', title: 'Project notes', tags: ['work'], notebooks: ['Work'], created: '2026-12-01T10:00:00.000Z', updated: '2026-12-02T10:00:00.000Z' }, previousRaw);
  const body = blobLinksToMirrorPaths(noteToMarkdown(doc), directory, attachments);
  return { file: composeMirrorFile(raw, body), body, raw };
}

describe('outgoing: document to file', () => {
  it('composes the same bytes as noteToMarkdown with frontMatterRaw, plus the attachment link rewrite', () => {
    const doc = noteDoc();
    const { file, raw } = writeFile(doc, null);
    expect(file).toBe(blobLinksToMirrorPaths(noteToMarkdown(doc, { frontMatterRaw: raw }), directory, attachments));
    expect(file.startsWith('---\nsavesphere_id: ')).toBe(true);
    expect(file).toContain('](../../_attachments/aaaaaaaa-diagram.png)');
    expect(file).not.toContain('/api/v1/savesphere/blobs/');
  });

  it('a file written, read and written again is stable, and the document read back equals the document', () => {
    const doc = noteDoc();
    const first = writeFile(doc, null);
    const parts = splitMirrorFile(first.file);
    expect(parts.frontMatterRaw).toBe(first.raw);
    const restored = mirrorPathsToBlobLinks(parts.body, attachments);
    const back = markdownToDoc(restored, { makeId: counter('z'), ...trusted }).doc;
    expect(visibleKeys(back)).toEqual(visibleKeys(doc));
    expect(writeFile(back, parts.frontMatterRaw).file).toBe(first.file);
  });
});

describe('incoming: file edits to the document', () => {
  it('applies an external edit to a block and a front matter edit as metadata operations', () => {
    const doc = noteDoc();
    const written = writeFile(doc, null);
    const ids = docToIR(doc).map((b) => b.id);
    const els = doc.getXmlFragment(CONTENT_FIELD).toArray();
    // the user edits one paragraph and the tags in an external editor
    const edited = written.file.replace('near the old river bank today.', 'near the old river bank on Tuesday.').replace('tags:\n  - "work"', 'tags:\n  - "work"\n  - "new"');
    const parts = splitMirrorFile(edited);
    const front = parseMirrorFrontMatter(parts.frontMatterRaw!);
    expect(front.ok).toBe(true);
    if (!front.ok) return;
    const ops = frontMatterToOps(front.fields, { itemId: ID, revision: 3, title: 'Project notes', tags: ['work'], collectionIds: [] }, []);
    expect(ops.ops).toEqual([{ type: 'tag.add', itemId: ID, name: 'new' }]);

    const lastWritten = written.body;
    const fileBody = parts.body;
    const ours = blobLinksToMirrorPaths(noteToMarkdown(doc), directory, attachments);
    const decision = decideMirrorMerge({ lastWritten, doc: ours, file: fileBody }, mergeText3);
    expect(decision.kind).toBe('file-only');
    if (decision.kind !== 'file-only') return;
    const text = mirrorPathsToBlobLinks(decision.text, attachments);
    const report = applyMarkdownEdit(doc, noteToMarkdown(doc), text, { makeId: counter('x'), trustBlockIds: true });
    expect(report.modified).toBe(1);
    expect(docToIR(doc).map((b) => b.id)).toEqual(ids);
    expect(doc.getXmlFragment(CONTENT_FIELD).toArray().every((el, i) => el === els[i])).toBe(true);
    expect(noteToMarkdown(doc)).toContain('on Tuesday.');
  });

  it('merges a live edit and a file edit to different blocks, keeping both and every block id', () => {
    const doc = noteDoc();
    const written = writeFile(doc, null);
    const ids = docToIR(doc).map((b) => b.id);
    // live edit in the app: the heading gains text
    const heading = doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement;
    doc.transact(() => (heading.get(0) as Y.XmlText).insert(0, 'My '));
    // external edit of the last paragraph
    const edited = written.file.replace('Last paragraph here.', 'Last paragraph here, extended.');
    const ours = noteToMarkdown(doc);
    const decision = decideMirrorMerge({ lastWritten: written.body, doc: blobLinksToMirrorPaths(ours, directory, attachments), file: splitMirrorFile(edited).body }, mergeText3);
    expect(decision.kind).toBe('merged');
    if (decision.kind !== 'merged') return;
    const merged = mirrorPathsToBlobLinks(decision.text, attachments);
    applyMarkdownEdit(doc, ours, merged, { makeId: counter('x'), trustBlockIds: true });
    const now = noteToMarkdown(doc);
    expect(now).toContain('# My Project notes');
    expect(now).toContain('Last paragraph here, extended.');
    expect(docToIR(doc).map((b) => b.id)).toEqual(ids);
    expect(visibleKeys(doc)).toEqual(markdownToIR(merged, trusted).blocks.filter((b) => !isInvisible(b)).map(keyOf));
  });

  it('reports a conflict for the same words edited on both sides and leaves the document alone', () => {
    const doc = noteDoc();
    const written = writeFile(doc, null);
    const para = doc.getXmlFragment(CONTENT_FIELD).get(1) as Y.XmlElement;
    const text = para.get(0) as Y.XmlText;
    doc.transact(() => { const at = text.toString().indexOf('brown'); text.delete(at, 5); text.insert(at, 'red'); });
    const before = noteToMarkdown(doc);
    const edited = written.file.replace('quick brown fox', 'quick green fox');
    const decision = decideMirrorMerge({ lastWritten: written.body, doc: blobLinksToMirrorPaths(before, directory, attachments), file: splitMirrorFile(edited).body }, mergeText3);
    expect(decision).toEqual({ kind: 'conflict', blocks: [1] });
    expect(noteToMarkdown(doc)).toBe(before);
  });

  it('a trailing ^word in third-party text is a block id only with trustBlockIds (the mirror and DUDE-DevTools-format files), never otherwise', () => {
    const doc = noteDoc();
    const base = noteToMarkdown(doc);
    const incoming = `${base}\nA pasted paragraph that ends with a caret word ^hijack\n`;
    const untrusted = noteDoc();
    applyMarkdownEdit(untrusted, base, incoming, { makeId: counter('u') });
    expect(docToIR(untrusted).map((b) => b.id)).not.toContain('hijack');
    expect(noteToMarkdown(untrusted)).toContain('caret word ^hijack ^u1');
    const mirrored = noteDoc();
    applyMarkdownEdit(mirrored, base, incoming, { makeId: counter('u'), trustBlockIds: true });
    expect(docToIR(mirrored).map((b) => b.id)).toContain('hijack');
  });

  it('a file whose front matter is hostile still applies its body, and the stored raw block is not carried over', () => {
    const doc = noteDoc();
    const written = writeFile(doc, null);
    const hostile = `---\nsavesphere_id: ${ID}\nbase: &a\n  x: 1\nmerged:\n  <<: *a\n---\n\n${written.body}`;
    const parts = splitMirrorFile(hostile);
    expect(parseMirrorFrontMatter(parts.frontMatterRaw!)).toEqual({ ok: false, reason: 'unsupported-syntax' });
    expect(parts.body).toBe(written.body);
    const rewritten = writeFile(doc, parts.frontMatterRaw);
    expect(rewritten.file).toBe(written.file);
  });

  it('layout and moves for the same item are stable across runs', () => {
    const items = [{ id: ID, type: 'note', title: 'Project notes', collectionIds: [] as string[], attachments: [{ id: 'a1', sha256: SHA, name: 'diagram.png' }] }];
    const one = planMirrorLayout(items, [], { scope: { all: true } });
    const two = planMirrorLayout(items, [], { scope: { all: true } });
    expect(one.files).toEqual(two.files);
    expect(one.files[0]!.attachments[0]!.path).toBe(attachments[0]!.path);
  });
});
