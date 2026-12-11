import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { CONTENT_FIELD, noteToMarkdown } from '@dude-devtools/savesphere-doc';
import { markdownToDoc, plainTextToIR, buildDocFromBlocks } from '@dude-devtools/savesphere-doc/markdown-to-doc';
import { createSaveSphereExtensions } from './extensions.js';

/**
 * Milestone 894: every document `markdownToDoc` builds is valid in the REAL editor schema (the Tiptap extension set, run headless), which is the check the Milestone 891 spike
 * used. It lives here because this package already depends on `@dude-devtools/savesphere-doc` and Tiptap; the Markdown corpus is the one the doc package's own spec uses.
 */
const schema = getSchema(createSaveSphereExtensions());
const CORPUS = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..', 'savesphere-doc', 'src', '__fixtures__', 'markdown-corpus');
const counter = (): (() => string) => { let n = 0; return () => `id${(++n).toString(36)}`; };

function check(doc: Y.Doc): void {
  const root = yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(CONTENT_FIELD), schema);
  root.check(); // throws on a node the schema does not allow in that place
}

describe('markdownToDoc builds documents valid in the editor schema', () => {
  it('has the node kinds the importer builds, and the version 2 image and inkBlock atoms (PD-223)', () => {
    expect(Object.keys(schema.nodes)).toEqual(expect.arrayContaining(['image', 'inkBlock']));
    for (const name of ['paragraph', 'heading', 'bulletList', 'orderedList', 'taskList', 'table', 'codeBlock', 'wikilink', 'mathBlock']) expect(Object.keys(schema.nodes)).toContain(name);
  });

  const files = readdirSync(CORPUS).filter((f) => f.endsWith('.md')).sort();
  for (const file of files) {
    it(`${file}`, () => {
      const source = readFileSync(path.join(CORPUS, file), 'utf8');
      const first = markdownToDoc(source, { makeId: counter(), blockIdSuffix: true });
      expect(() => check(first.doc)).not.toThrow();
      // the exporter's output, rebuilt, is valid too
      expect(() => check(markdownToDoc(noteToMarkdown(first.doc), { makeId: counter(), blockIdSuffix: true }).doc)).not.toThrow();
    });
  }

  it('is valid for edge cases: empty blocks, an empty list item, a quote with no content, tables, nested lists, unusual marks', () => {
    const cases = [
      '>', '- ', '-\n', '1.\n', '> \n>\n', '| a |\n| - |\n', '| a | b |\n| - | - |\n', '- a\n  - b\n    - c\n', '1. a\n   1. b\n', '- [ ]\n- [x] \n',
      '- [ ] a\n  - [x] b\n', '```\n```\n', '$$\n$$\n', '***\n---\n___\n', '**a *b ~~c `d` e~~ f* g**\n', '[[x]] [[x|y]] [[x#^b]]\n', '# \n## \n', '<b>raw</b>\n', 'a\\nb\n',
      '> - quote\n>   - list\n>\n> ```\n> code\n> ```\n', '- a\n\n  para in item\n\n  ```\n  code in item\n  ```\n',
    ];
    for (const source of cases) expect(() => check(markdownToDoc(source, { makeId: counter() }).doc), JSON.stringify(source)).not.toThrow();
  });

  it('builds an empty fragment for empty text, like createNoteDoc (the editor fills in its own first paragraph; an empty fragment is not a schema error here)', () => {
    for (const source of ['', '\n\n', '   \n']) expect(markdownToDoc(source, { makeId: counter() }).blocks).toBe(0);
  });

  it('is valid for plain-text builds and for a very large single paragraph filled in chunks', () => {
    expect(() => check(buildDocFromBlocks(plainTextToIR('# a\nb\n\nc'), { makeId: counter() }).doc)).not.toThrow();
    const big = markdownToDoc(`${'word **bold** '.repeat(20_000)}\n\n\`\`\`\n${'code\n'.repeat(30_000)}\`\`\`\n`, { makeId: counter() });
    expect(Math.max(...big.updateSizes)).toBeLessThanOrEqual(64 * 1024);
    expect(() => check(big.doc)).not.toThrow();
  });
});
