import { afterEach, describe, expect, it } from 'vitest';
import { createImporterRegistry } from '../../importer-registry.js';
import { PRODUCTION_IMPORTERS } from '../../importers.js';
import { createFolderImporter } from './folder-importer.js';
import { parseFrontMatter, tagsOf } from './front-matter.js';
import { IMPORTER_FIXTURES, PNG_1X1, folderFiles, importerWorld, zipOfBytes } from '../importer-fixtures.js';
import type { ImporterWorld } from '../importer-fixtures.js';

/**
 * The folders-of-files-and-Markdown importer (32-SS3, Milestone 914): the synthetic fixture through the real pipeline (collections from folders, front matter, wikilinks and relative links resolved to imported
 * notes, referenced files as attachments, unreferenced files as file items, idempotent re-run), the front matter subset parser, a single Markdown file, and the hostile cases (path traversal, YAML tricks, budgets).
 */
const KIND = 'folder-markdown';
const fixture = IMPORTER_FIXTURES.find((f) => f.kind === KIND)!;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const worlds: ImporterWorld[] = [];
const open = (registry?: ReturnType<typeof createImporterRegistry>): ImporterWorld => { const w = importerWorld(registry); worlds.push(w); return w; };
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });

describe('folder fixture through the pipeline', () => {
  it('previews notes, the loose file and the collections, and skips hidden files silently', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(w.run(id)).toMatchObject({ state: 'previewed', staged: { items: 4, attachments: 3 }, error: null });
    expect(w.run(id).warnings).toEqual([]);
    const preview = w.service.preview(id);
    expect(preview.types).toEqual({ notes: 3, bookmarks: 0, files: 1 });
    expect(preview.sample.map((s) => [s.title, s.type, s.collectionPath, s.tags])).toEqual([
      ['Alpha note', 'note', ['notes'], ['project', 'two words']],
      ['Beta', 'note', [], []],
      ['Gamma', 'note', ['notes'], []],
      ['loose.pdf', 'file', ['docs'], []],
    ]);
  });

  it('commits: front matter, wikilinks and relative links to notes, attachments with links, code and anchors untouched', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    await w.commit(id);
    expect(w.run(id)).toMatchObject({ state: 'committed', commit: { created: 4, failed: 0, skipped: 0 } });
    const alpha = w.itemByTitle('Alpha note');
    const beta = w.itemByTitle('Beta');
    const text = w.textOf(alpha.id);
    // Links to a note in the archive are wikilinks (by title), a missing target stays as written, a web link is untouched.
    expect(text).toContain('See [[Beta]] and [[Beta|the beta note]] and [[Beta|the other]] and [[Nowhere]].');
    expect(text).toContain('[a site](https://example.test/x)'.replace('a site', 'site'));
    expect(text).toContain('[climb](../../../../etc/passwd)');
    // Third-party Markdown: a trailing anchor-looking suffix is text, not a block id.
    expect(text).toContain('A line with an anchor-looking suffix ^abc123');
    expect(w.fx.rows('SELECT 1 AS x FROM links WHERE from_item_id = ? AND to_item_id = ? AND source = ?', alpha.id, beta.id, 'wikilink').length).toBeGreaterThan(0);
    expect(w.fx.rows("SELECT target_text FROM links WHERE from_item_id = ? AND to_item_id IS NULL", alpha.id)).toEqual([{ target_text: 'Nowhere' }]);
    // The note that is committed first links forward and back: Beta links to Alpha by its TITLE.
    expect(w.fx.rows('SELECT 1 AS x FROM links WHERE from_item_id = ? AND to_item_id = ?', beta.id, alpha.id).length).toBeGreaterThan(0);
    // Code stays as it was.
    expect(text).toContain('[[Beta]] stays in code');
    expect(text).toContain('`[[Beta]]` stays too');

    const attachments = w.fx.rows('SELECT name, media_type, blob_sha256 FROM attachments WHERE item_id = ? ORDER BY name', alpha.id) as Array<{ name: string; media_type: string; blob_sha256: string }>;
    expect(attachments.map((a) => [a.name, a.media_type])).toEqual([['pic.png', 'image/png'], ['spec.pdf', 'application/pdf']]);
    expect(text).toContain(`[image: diagram](/api/v1/savesphere/blobs/${attachments[0]!.blob_sha256})`);
    expect(text).toContain(`[the spec](/api/v1/savesphere/blobs/${attachments[1]!.blob_sha256})`);

    const meta = JSON.parse((w.fx.rows('SELECT source_meta FROM items WHERE id = ?', alpha.id)[0] as { source_meta: string }).source_meta);
    expect(meta.source).toMatchObject({ path: 'notes/Alpha.md', name: 'Alpha.md', frontMatter: { title: 'Alpha note', aliases: ['Alef'], date: '2024-01-05', tags: ['project', 'two words'] } });
    expect(meta.source.sha256).toMatch(/^[0-9a-f]{64}$/);

    const gamma = w.itemByTitle('Gamma');
    expect(w.textOf(gamma.id)).toContain('left alone');
    expect(w.fx.rows('SELECT 1 AS x FROM links WHERE from_item_id = ?', gamma.id)).toEqual([]);
    const loose = w.itemByTitle('loose.pdf');
    expect(loose.type).toBe('file');
    expect(w.fx.rows("SELECT role, media_type FROM attachments WHERE item_id = ?", loose.id)).toEqual([{ role: 'original', media_type: 'application/pdf' }]);
    expect(w.fx.rows("SELECT name FROM collections WHERE name NOT LIKE 'Import:%' ORDER BY name")).toEqual([{ name: 'docs' }, { name: 'notes' }]);
    expect(w.fx.count('items', "title LIKE '%app.json%' OR title LIKE '%DS_Store%'")).toBe(0);
  });

  it('skips an unchanged re-run and versions an edited note', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const second = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(w.service.preview(second).plan).toEqual({ create: 0, newVersion: 0, unchanged: 4 });
    const third = await w.previewed(KIND, fixture.buildChanged(), fixture.fileName);
    expect(w.service.preview(third).plan).toEqual({ create: 0, newVersion: 1, unchanged: 3 });
    await w.commit(third);
    expect(w.run(third).commit).toMatchObject({ versioned: 1, unchanged: 3, created: 0 });
    expect(w.textOf(w.itemByTitle('Alpha note').id)).toContain('An added paragraph.');
    expect(w.fx.count('items', 'inbox_reason IS NULL')).toBe(4);
  });

  it('imports one Markdown file and one text file as a single note', async () => {
    const w = open();
    const md = await w.previewed(KIND, utf8('---\ntitle: Solo\ntags: a, b\n---\nHello [[Elsewhere]].\n'), 'whatever.md');
    expect(w.service.preview(md).sample.map((s) => [s.title, s.tags, s.collectionPath])).toEqual([['Solo', ['a', 'b'], []]]);
    const txt = await w.previewed(KIND, utf8('plain *text*\n\n# not a heading'), 'Notes.txt');
    await w.commit(txt);
    expect(w.textOf(w.itemByTitle('Notes').id)).toContain('plain \\*text\\*');
  });
});

describe('front matter subset', () => {
  it('reads scalars, quoted strings, inline and block lists and block scalars; keeps the body', () => {
    const { data, body } = parseFrontMatter('---\ntitle: "A: B"\nflag: true\nlist: [x, "y, z", \'w\']\nitems:\n  - one\n  - two\nnote: |\n  line one\n  line two\nfolded: >\n  a\n  b\nempty:\nnested:\n  key: ignored\n# comment\n---\nBody\n');
    expect(data).toEqual({ title: 'A: B', flag: 'true', list: ['x', 'y, z', 'w'], items: ['one', 'two'], note: 'line one\nline two', folded: 'a b' });
    expect(body).toBe('Body\n');
  });

  it('is not front matter when a line cannot be placed, when it never closes or when it is empty', () => {
    for (const text of ['---\nthis is not a key value line\n---\nbody', '---\ntitle: x\nbody that never closes', '---\n---\nbody', 'no front matter\n---\ntitle: x\n---\n']) {
      const out = parseFrontMatter(text);
      expect(out.data).toBeNull();
      expect(out.body).toBe(text);
    }
  });

  it('never interprets anchors, aliases, merge keys, tags or prototype keys, and bounds what it keeps', () => {
    const { data } = parseFrontMatter(`---\nbase: &anchor\n  a: 1\nlol: &a ["x", "y"]\nlol2: [*a, *a, *a]\nmerge:\n  <<: *anchor\n<<: *anchor\n__proto__: polluted\nconstructor: x\nprototype: y\ntyped: !!python/object/apply:os.system ["echo no"]\nlong: ${'x'.repeat(2000)}\n${Array.from({ length: 80 }, (_v, i) => `k${i}: v`).join('\n')}\n---\n`);
    expect(Object.keys(data!)).not.toEqual(expect.arrayContaining(['<<', '__proto__', 'constructor', 'prototype']));
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(data!['long']).toHaveLength(500);
    expect(Object.keys(data!).length).toBeLessThanOrEqual(60);
    // Anchors and tags are kept as literal text and never expanded or executed.
    expect(data!['typed']).toContain('!!python');
    expect(data!['lol2']).toEqual(['*a', '*a', '*a']);
  });

  it('a block over its size bound is not front matter', () => {
    const text = `---\n${'k: v\n'.repeat(300)}---\nbody`;
    expect(parseFrontMatter(text).data).toBeNull();
    expect(parseFrontMatter(`---\ntitle: x\n${'#'.repeat(20_000)}\n---\nbody`).data).toBeNull();
  });

  it('splits tag values', () => {
    expect(tagsOf('a, #b  c')).toEqual(['a', 'b', 'c']);
    expect(tagsOf(['#x', ' y '])).toEqual(['x', 'y']);
    expect(tagsOf(undefined)).toEqual([]);
  });
});

describe('hostile folders', () => {
  it.each([
    ['a zip-slip path', { '../evil.md': utf8('x'), 'ok.md': utf8('y') }],
    ['an absolute path', { '/abs/evil.md': utf8('x') }],
    ['a drive path', { 'C:/evil.md': utf8('x') }],
  ])('refuses %s as archive-refused and stages nothing', async (_n, files) => {
    const w = open();
    const id = await w.previewed(KIND, zipOfBytes(files), 'x.zip');
    expect(w.run(id)).toMatchObject({ state: 'failed', error: 'archive-refused', staged: { items: 0 } });
    expect(w.fx.count('items')).toBe(0);
  });

  it('never resolves a link or wikilink outside the archive, and never reads a path from a link', async () => {
    const w = open();
    const files = { 'a/Note.md': utf8('[x](../../secret.txt) [y](..%2F..%2Fsecret.txt) [[../../secret]] [z](file:///etc/passwd) [w](C:\\\\win.ini) ![i](/etc/passwd)') };
    const id = await w.previewed(KIND, zipOfBytes(files), 'x.zip');
    expect(w.run(id)).toMatchObject({ state: 'previewed', staged: { items: 1, attachments: 0 } });
    await w.commit(id);
    const text = w.textOf(w.itemByTitle('Note').id);
    expect(text).toContain('../../secret.txt');
    expect(text).toContain('file:///etc/passwd');
    expect(w.fx.count('attachments')).toBe(0);
  });

  it('keeps a hostile front matter block as text-only data and the title safe', async () => {
    const w = open();
    const bytes = zipOfBytes({ 'n.md': utf8('---\ntitle: "<script>alert(1)</script> \\u202e evil"\ntags: [<img src=x onerror=alert(1)>]\n---\nbody') });
    const id = await w.previewed(KIND, bytes, 'x.zip');
    await w.commit(id);
    const rows = w.fx.rows("SELECT title FROM items WHERE inbox_reason IS NULL") as Array<{ title: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).not.toMatch(/\u202e/);
  });

  it('skips a file past the per-file budget and a note past the text budget with closed warnings, and keeps the rest', async () => {
    const registry = createImporterRegistry([createFolderImporter({ maxFileBytes: 100, maxTextBytes: 150 })]);
    const w = open(registry);
    const files = { 'a.md': utf8('x'.repeat(100)), 'b.md': utf8('y'.repeat(100)), 'big.bin': new Uint8Array(1000).fill(7), 'small.bin': new Uint8Array(50).fill(9), 'pic.png': PNG_1X1 };
    const id = await w.previewed(KIND, zipOfBytes(files), 'x.zip');
    const codes = Object.fromEntries(w.run(id).warnings.map((x) => [x.code, x.count]));
    expect(codes).toEqual({ 'item-too-large': 1, 'attachment-too-large': 1 });
    expect(w.run(id).staged.items).toBe(3);
  });

  it('flattens folders nested past the collection depth with a warning', async () => {
    const w = open();
    const deep = `${Array.from({ length: 14 }, (_v, i) => `d${i}`).join('/')}/Deep.md`;
    const id = await w.previewed(KIND, zipOfBytes({ [deep]: utf8('deep') }), 'x.zip');
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['collection-depth']);
  });

  it('is registered and accepts a ZIP or one file', () => {
    expect(PRODUCTION_IMPORTERS.find((p) => p.kind === KIND)).toMatchObject({ label: 'Folder of files and Markdown', accepts: ['zip', 'file'] });
    expect(Object.keys(folderFiles())).toContain('notes/Alpha.md');
  });
});
