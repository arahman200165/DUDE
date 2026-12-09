import { afterEach, describe, expect, it } from 'vitest';
import { createImporterRegistry } from '../../importer-registry.js';
import { PRODUCTION_IMPORTERS } from '../../importers.js';
import { createEnexImporter } from './enex-importer.js';
import { enmlToMarkdown } from './enml.js';
import { IMPORTER_FIXTURES, PDF_BYTES, PNG_1X1, enexFile, enexFixtureNotes, enexNote, importerWorld, md5, zipOfBytes } from '../importer-fixtures.js';
import type { ImporterWorld } from '../importer-fixtures.js';

/**
 * The Evernote ENEX importer (32-SS3, Milestone 914): the synthetic fixture through the real pipeline (preview, commit, idempotent re-run, a changed note as a new version), the ENML conversion rules, and
 * the hostile cases (entity bombs, external entities, malformed XML, giant notes, giant text nodes).
 */
const KIND = 'evernote-enex';
const fixture = IMPORTER_FIXTURES.find((f) => f.kind === KIND)!;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const worlds: ImporterWorld[] = [];
const open = (registry?: ReturnType<typeof createImporterRegistry>): ImporterWorld => { const w = importerWorld(registry); worlds.push(w); return w; };
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });

describe('ENEX fixture through the pipeline', () => {
  it('previews counts and warnings, commits notes with tags, notebook collection and attachments', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    const run = w.run(id);
    expect(run).toMatchObject({ state: 'previewed', staged: { items: 3, attachments: 2 }, error: null });
    expect(run.warnings.map((x) => x.code).sort()).toEqual(fixture.expected.warnings);
    const preview = w.service.preview(id);
    expect(preview.types).toEqual({ notes: 3, bookmarks: 0, files: 0 });
    expect(preview.plan).toEqual({ create: 3, newVersion: 0, unchanged: 0 });
    expect(preview.sample.map((s) => [s.title, s.collectionPath])).toEqual([['Shopping & errands', ['Personal']], ['Vault', ['Personal']], ['Manual', ['Personal']]]);

    await w.commit(id);
    expect(w.run(id)).toMatchObject({ state: 'committed', commit: { created: 3, versioned: 0, unchanged: 0, failed: 0 } });
    const shopping = w.itemByTitle('Shopping & errands');
    const text = w.textOf(shopping.id);
    expect(text).toContain('Buy **milk** and [eggs](https://example.test/eggs).');
    expect(text).toContain('- [x] Call the bank');
    expect(text).toContain('- [ ] Pick up parcel');
    const png = w.fx.rows('SELECT blob_sha256, name, media_type FROM attachments WHERE item_id = ?', shopping.id);
    expect(png).toEqual([{ blob_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), name: 'receipt.png', media_type: 'image/png' }]);
    expect(text).toContain(`[image: receipt.png](/api/v1/savesphere/blobs/${(png[0] as { blob_sha256: string }).blob_sha256})`);
    expect(text).toContain('Source: [https://example.test/list](https://example.test/list)');
    expect(w.fx.rows('SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ? ORDER BY t.name', shopping.id).map((r) => (r as { name: string }).name)).toEqual(['errands', 'home life', 'imported:evernote-enex']);
    const meta = JSON.parse((w.fx.rows('SELECT source_meta FROM items WHERE id = ?', shopping.id)[0] as { source_meta: string }).source_meta);
    expect(meta.source).toMatchObject({ notebook: 'Personal', author: 'Pat Example', sourceUrl: 'https://example.test/list', created: '2024-01-31T10:15:00.000Z', updated: '2024-02-01T08:00:00.000Z' });

    const vault = w.textOf(w.itemByTitle('Vault').id);
    expect(vault).toContain('encrypted content');
    expect(vault).not.toContain('QUJDREVGRw');
    const manual = w.itemByTitle('Manual');
    expect(w.fx.rows('SELECT name, media_type FROM attachments WHERE item_id = ?', manual.id)).toEqual([{ name: 'manual.pdf', media_type: 'application/pdf' }]);
    expect(w.textOf(manual.id)).toContain('(attachment missing)');
    expect(w.fx.rows("SELECT c.name FROM collections c WHERE c.name NOT LIKE 'Import:%' ORDER BY c.name")).toEqual([{ name: 'Personal' }]);
  });

  it('skips an unchanged re-export and makes a new version of an edited note', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const second = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(w.service.preview(second).plan).toEqual({ create: 0, newVersion: 0, unchanged: 3 });
    await w.commit(second);
    expect(w.run(second).commit).toMatchObject({ created: 0, versioned: 0, unchanged: 3 });
    expect(w.fx.count('items', 'inbox_reason IS NULL')).toBe(3);

    const third = await w.previewed(KIND, fixture.buildChanged(), fixture.fileName);
    expect(w.service.preview(third).plan).toEqual({ create: 0, newVersion: 1, unchanged: 2 });
    await w.commit(third);
    expect(w.run(third).commit).toMatchObject({ created: 0, versioned: 1, unchanged: 2 });
    expect(w.textOf(w.itemByTitle('Shopping & errands').id)).toContain('and bread');
    expect(w.fx.count('items', 'inbox_reason IS NULL')).toBe(3);
  });

  it('reads a ZIP of notebooks: the folder is the stack, the file the notebook', async () => {
    const w = open();
    const bytes = zipOfBytes({ 'Work/Projects.enex': utf8(enexFile([enexNote({ title: 'Plan', created: '20240101T000000Z', enml: '<div>x</div>' })])), 'Work/readme.txt': utf8('ignored') });
    const id = await w.previewed(KIND, bytes, 'export.zip');
    expect(w.run(id).warnings).toEqual([{ code: 'entry-skipped', count: 1, sourceIds: ['Work/readme.txt'] }]);
    expect(w.service.preview(id).sample[0]!.collectionPath).toEqual(['Work', 'Projects']);
    await w.commit(id);
    const meta = JSON.parse((w.fx.rows('SELECT source_meta FROM items')[0] as { source_meta: string }).source_meta);
    expect(meta.source).toMatchObject({ notebook: 'Projects', stack: 'Work' });
  });

  it('uses a guid as the source id when the file has one, and numbers two notes with one title and time', async () => {
    const w = open();
    const xml = enexFile([
      enexNote({ title: 'With guid', guid: 'abc-123', enml: '<div>a</div>' }),
      enexNote({ title: 'Twin', created: '20240101T000000Z', enml: '<div>a</div>' }),
      enexNote({ title: 'Twin', created: '20240101T000000Z', enml: '<div>b</div>' }),
    ]);
    const id = await w.previewed(KIND, utf8(xml), 'x.enex');
    expect(w.fx.rows('SELECT source_id FROM import_staged_items WHERE run_id = ? ORDER BY ordinal', id).map((r) => (r as { source_id: string }).source_id)).toEqual([
      'guid:abc-123', expect.stringMatching(/^h:[0-9a-f]{32}$/), expect.stringMatching(/^h:[0-9a-f]{32}-2$/),
    ]);
  });
});

describe('ENML conversion', () => {
  const resource = { md5: md5(PNG_1X1), sha256: 'a'.repeat(64), name: 'p.png', image: true };
  const convert = async (enml: string) => (await enmlToMarkdown(enml, new Map([[resource.md5, resource]])))!;

  it('turns tasks into list items, images into attachment links and drops encrypted text', async () => {
    const out = await convert(`<?xml version="1.0"?><!DOCTYPE en-note SYSTEM "x.dtd"><en-note><div><en-todo checked="true"/> done</div><div><en-todo/> open</div><ul><li><en-todo/>in a list</li></ul><p>Pic <en-media hash="${resource.md5}" type="image/png"></en-media></p><div><en-crypt cipher="AES">SECRET</en-crypt></div></en-note>`);
    expect(out.markdown).toContain('- [x] done\n- [ ] open');
    expect(out.markdown).toContain('- [ ] in a list');
    expect(out.markdown).toContain(`[image: p.png](/api/v1/savesphere/blobs/${'a'.repeat(64)})`);
    expect(out.markdown).toContain('[encrypted content]');
    expect(out.markdown).not.toContain('SECRET');
    expect(out.warnings).toEqual(['encrypted-content']);
  });

  it('never keeps scripts, event handlers, javascript links or forged markers', async () => {
    const out = await convert('<en-note><script>alert(1)</script><div onclick="x()">hi</div><a href="javascript:alert(1)">bad</a>M0</en-note>');
    expect(out.markdown).not.toMatch(/alert|onclick|javascript:/);
    expect(out.markdown).toContain('hi');
    expect(out.markdown).not.toContain('');
  });

  it('refuses a doctype with an internal subset and a document the pre-scan refuses', async () => {
    expect(await enmlToMarkdown('<!DOCTYPE en-note [<!ENTITY x "y">]><en-note>a</en-note>', new Map())).toBeNull();
    expect(await enmlToMarkdown(`<en-note>${'<div>'.repeat(500)}x</en-note>`, new Map())).toBeNull();
  });
});

describe('hostile ENEX', () => {
  const failed = async (xml: string, registry?: ReturnType<typeof createImporterRegistry>): Promise<{ w: ImporterWorld; id: string }> => {
    const w = open(registry);
    const id = await w.previewed(KIND, utf8(xml), 'bad.enex');
    return { w, id };
  };

  it.each([
    ['a billion-laughs entity bomb', `<?xml version="1.0"?>\n<!DOCTYPE en-export [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]>\n<en-export><note><title>&c;</title></note></en-export>`],
    ['an external entity', `<?xml version="1.0"?>\n<!DOCTYPE en-export [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>\n<en-export><note><title>&xxe;</title></note></en-export>`],
    ['an undefined entity', '<en-export><note><title>&nope;</title></note></en-export>'],
    ['malformed XML', '<en-export><note><title>x</note></en-export>'],
    ['a truncated file', `<en-export>${enexNote({ title: 'ok', enml: '<div>x</div>' })}<note><title>cut`],
    ['a wrong root', '<html><body><note><title>x</title></note></body></html>'],
    ['not XML at all', 'plain text, not an export'],
    ['elements nested far too deep', `<en-export>${'<a>'.repeat(40)}${'</a>'.repeat(40)}</en-export>`],
  ])('fails %s safely as parse-failed, stages nothing and reports no content', async (_name, xml) => {
    const { w, id } = await failed(xml);
    expect(w.run(id)).toMatchObject({ state: 'failed', error: 'parse-failed', staged: { items: 0 } });
    const refused = w.fx.outbox().find((r) => r.event === 'savesphere.import-refused')!;
    expect(refused.payload_json).not.toMatch(/passwd|aaaa|nope|ok/);
    expect(w.fx.count('items')).toBe(0);
  });

  it('stages a note whose ENML is over the size cap without its body, with a closed warning', async () => {
    const registry = createImporterRegistry([createEnexImporter({ maxEnmlChars: 200 })]);
    const xml = enexFile([enexNote({ title: 'Huge', created: '20240101T000000Z', enml: `<div>${'x'.repeat(5000)}</div>`, resources: [{ data: PNG_1X1, mime: 'image/png', fileName: 'a.png' }] }), enexNote({ title: 'Small', created: '20240102T000000Z', enml: '<div>fine</div>' })]);
    const { w, id } = await failed(xml, registry);
    expect(w.run(id)).toMatchObject({ state: 'previewed', staged: { items: 2, attachments: 1 } });
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['content-refused']);
    await w.commit(id);
    expect(w.textOf(w.itemByTitle('Small').id)).toContain('fine');
    expect(w.textOf(w.itemByTitle('Huge').id)).not.toContain('xxxx');
  });

  it('drops a resource over its cap with attachment-too-large and keeps the note', async () => {
    const registry = createImporterRegistry([createEnexImporter({ maxResourceBytes: 10 })]);
    const xml = enexFile([enexNote({ title: 'Big file', enml: '<div>x</div>', resources: [{ data: PDF_BYTES, mime: 'application/pdf', fileName: 'big.pdf' }] })]);
    const { w, id } = await failed(xml, registry);
    expect(w.run(id)).toMatchObject({ state: 'previewed', staged: { items: 1, attachments: 0 } });
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['attachment-too-large']);
  });

  it('fails a text node over its cap (a giant base64 payload) instead of holding it', async () => {
    const registry = createImporterRegistry([createEnexImporter({ maxTextChars: 1000 })]);
    const xml = enexFile([enexNote({ title: 'Giant', enml: '<div>x</div>', resources: [{ data: Buffer.alloc(0), mime: 'image/png', encoded: 'QUJD'.repeat(5000) }] })]);
    const { w, id } = await failed(xml, registry);
    expect(w.run(id)).toMatchObject({ state: 'failed', error: 'parse-failed' });
  });

  it('is registered under its kind and accepts a ZIP or one file', () => {
    expect(PRODUCTION_IMPORTERS.find((p) => p.kind === KIND)).toMatchObject({ label: 'Evernote', accepts: ['zip', 'file'] });
    expect(enexFixtureNotes()).toHaveLength(3);
  });
});
