import { afterEach, describe, expect, it } from 'vitest';
import { PRODUCTION_IMPORTERS } from '../../importers.js';
import { scanNetscape } from './bookmarks-importer.js';
import { IMPORTER_FIXTURES, bookmarksHtml, importerWorld, zipOfBytes } from '../importer-fixtures.js';
import type { ImporterWorld } from '../importer-fixtures.js';

/**
 * The Netscape bookmarks importer (32-SS3, Milestone 914): the synthetic fixture through the real pipeline (folders as collections, tags, dates, duplicates by normalized address, pending bookmarks for the
 * background metadata sweep, idempotent re-run), the tolerant tokenizer on loose and hostile HTML, and the limits.
 */
const KIND = 'browser-bookmarks';
const fixture = IMPORTER_FIXTURES.find((f) => f.kind === KIND)!;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const worlds: ImporterWorld[] = [];
const open = (): ImporterWorld => { const w = importerWorld(); worlds.push(w); return w; };
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });

describe('bookmarks fixture through the pipeline', () => {
  it('previews folders as collection paths and reports the duplicate and the bookmarklet', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(w.run(id)).toMatchObject({ state: 'previewed', staged: { items: 3, attachments: 0 }, error: null });
    const warnings = w.run(id).warnings;
    expect(warnings.map((x) => x.code).sort()).toEqual(['duplicate-url', 'entry-skipped']);
    expect(warnings.find((x) => x.code === 'duplicate-url')).toMatchObject({ count: 1, sourceIds: ['https://example.test/docs?page=2'] });
    const preview = w.service.preview(id);
    expect(preview.types).toEqual({ notes: 0, bookmarks: 3, files: 0 });
    expect(preview.sample.map((s) => [s.title, s.collectionPath])).toEqual([
      ['Example docs & guides', ['Bookmarks bar', 'Dev & Tools']], ['Second page', ['Bookmarks bar', 'Dev & Tools']], ['other.example.test', ['Other bookmarks']],
    ]);
  });

  it('commits pending bookmarks with tags, dates, the description as a note and the duplicate folder noted', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    await w.commit(id);
    expect(w.run(id)).toMatchObject({ state: 'committed', commit: { created: 3, failed: 0 } });
    const docs = w.itemByTitle('Example docs & guides');
    expect(docs.type).toBe('bookmark');
    // Pending, so the existing link-fetch sweep fetches title, description and icon in the background; the import itself makes no request.
    expect(w.fx.rows('SELECT url, normalized_url, fetch_state FROM bookmarks WHERE item_id = ?', docs.id)).toEqual([
      { url: 'https://example.test/docs?utm_source=newsletter&page=2', normalized_url: 'https://example.test/docs?page=2', fetch_state: 'pending' },
    ]);
    expect(w.fx.rows('SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ? ORDER BY t.name', docs.id).map((r) => (r as { name: string }).name)).toEqual(['docs', 'imported:browser-bookmarks', 'reference']);
    const meta = JSON.parse((w.fx.rows('SELECT source_meta FROM items WHERE id = ?', docs.id)[0] as { source_meta: string }).source_meta);
    expect(meta.source).toEqual({ addedAt: '2023-11-14T22:15:00.000Z', modifiedAt: '2023-11-14T22:16:40.000Z', folder: 'Bookmarks bar / Dev & Tools', alsoIn: ['Other bookmarks'] });
    expect(w.textOf(docs.id)).toContain('The reference documentation.');
    // The bookmark's collection is the nested folder under the run's collection.
    expect(w.fx.rows("SELECT c.name, p.name AS parent FROM collections c LEFT JOIN collections p ON p.id = c.parent_id WHERE c.name = 'Dev & Tools'")).toEqual([{ name: 'Dev & Tools', parent: 'Bookmarks bar' }]);
    // No request was made and no image or icon was stored.
    expect(w.fx.count('attachments')).toBe(0);
  });

  it('skips an unchanged re-export and makes a new version of a renamed bookmark', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const second = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(w.service.preview(second).plan).toEqual({ create: 0, newVersion: 0, unchanged: 3 });
    const third = await w.previewed(KIND, fixture.buildChanged(), fixture.fileName);
    expect(w.service.preview(third).plan).toEqual({ create: 0, newVersion: 1, unchanged: 2 });
    await w.commit(third);
    expect(w.run(third).commit).toMatchObject({ versioned: 1, unchanged: 2 });
    expect(w.itemByTitle('Second page (renamed)')).toBeDefined();
    expect(w.fx.count('bookmarks')).toBe(3);
  });

  it('reads the file from a ZIP and skips other entries', async () => {
    const w = open();
    const id = await w.previewed(KIND, zipOfBytes({ 'export/bookmarks.html': utf8(bookmarksHtml()), 'export/notes.txt': utf8('x') }), 'export.zip');
    expect(w.run(id).staged.items).toBe(3);
    expect(w.run(id).warnings.find((x) => x.code === 'entry-skipped')?.count).toBe(2);
  });

  it('is registered and accepts one file or a ZIP', () => {
    expect(PRODUCTION_IMPORTERS.find((p) => p.kind === KIND)).toMatchObject({ label: 'Browser bookmarks', accepts: ['zip', 'file'] });
  });
});

describe('the tokenizer', () => {
  it('reads upper and lower case tags, unquoted attributes, missing closers and nested folders', () => {
    const { links } = scanNetscape('<dl><dt><h3>A</h3><dl><dt><h3>B</h3><dl><dt><a href=https://example.test/x tags="one,two">X</a></dl></dl><dt><a HREF=\'https://example.test/y\'>Y</A></dl>');
    expect(links.map((l) => [l.title, l.href, l.path, l.tags])).toEqual([['X', 'https://example.test/x', ['A', 'B'], ['one', 'two']], ['Y', 'https://example.test/y', [], []]]);
  });

  it('decodes entities in titles, ignores the file title as a folder, and keeps text inside a link flat', () => {
    const { links } = scanNetscape('<H1>My file</H1><DL><DT><A HREF="https://example.test/?a=1&amp;b=2">A &lt;b&gt; &#38; <i>c</i> &unknown;</A></DL>');
    expect(links[0]).toMatchObject({ title: 'A <b> & c &unknown;', href: 'https://example.test/?a=1&b=2', path: [] });
  });

  it('survives hostile input: unterminated tags and quotes, binary junk, a huge attribute, thousands of nested lists', () => {
    expect(scanNetscape('<a href="https://example.test/').links).toEqual([]);
    expect(scanNetscape('<a href="x" ' + 'y="z" '.repeat(10) + '\u0000\u0001<<<>>><dl><dt><a').links.length).toBeLessThanOrEqual(1);
    const deep = scanNetscape(`${'<dl><dt><h3>f</h3>'.repeat(500)}<dt><a href="https://example.test/deep">deep</a>`);
    expect(deep.tooDeep).toBeGreaterThan(0);
    expect(deep.links[0]!.path.length).toBeLessThanOrEqual(40);
    const started = Date.now();
    scanNetscape(`<dl>${'<dt><a href="https://example.test/x">'.repeat(20_000)}`);
    scanNetscape('<'.repeat(200_000));
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('refuses a file that holds no links and a non-http address through closed warnings', async () => {
    const w = open();
    const id = await w.previewed(KIND, utf8('<html><body>not a bookmark file</body></html>'), 'bookmarks.html');
    expect(w.run(id)).toMatchObject({ state: 'previewed', staged: { items: 0 } });
    expect(w.run(id).warnings).toEqual([{ code: 'entry-skipped', count: 1, sourceIds: ['bookmarks.html'] }]);
    const mixed = await w.previewed(KIND, utf8('<DL><DT><A HREF="ftp://example.test/f">ftp</A><DT><A HREF="relative/path">rel</A><DT><A HREF="data:text/html,x">data</A><DT><A HREF="https://example.test/ok">ok</A></DL>'), 'b.html');
    expect(w.run(mixed).staged.items).toBe(1);
    expect(w.run(mixed).warnings.map((x) => [x.code, x.count]).sort()).toEqual([['entry-skipped', 2], ['item-invalid', 1]]);
  });
});
