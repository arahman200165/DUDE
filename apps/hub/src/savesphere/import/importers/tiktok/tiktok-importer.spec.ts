import { zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { IMPORTER_FIXTURES, importerWorld } from '../importer-fixtures.js';
import type { ImporterWorld } from '../importer-fixtures.js';
import { createImporterRegistry } from '../../importer-registry.js';
import { TIKTOK_SHORT, TIKTOK_SHORT_2, TIKTOK_VIDEO_1, TIKTOK_VIDEO_2, tiktokUserData, tiktokZip } from '../social-fixtures.js';
import { createTikTokImporter, tiktokDateOf } from './tiktok-importer.js';
import { isTikTokShortLink } from './tiktok-links.js';

/**
 * The TikTok importer (32-SS3, Milestone 916): favorites and likes as tagged bookmarks (one bookmark for a video in both lists), both layouts of the export (one `user_data` file, a zip of `Activity/` files), the
 * skipped lists, short links staged as written and counted (nothing is fetched at parse or preview time), an idempotent re-run, and hostile JSON. The resolution of short links after the commit is specced in
 * `import-short-links.spec.ts`. Every export here is invented.
 */
const KIND = 'tiktok';
const fixture = IMPORTER_FIXTURES.find((f) => f.kind === KIND)!;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const worlds: ImporterWorld[] = [];
const open = (registry?: ReturnType<typeof createImporterRegistry>): ImporterWorld => { const w = importerWorld(registry); worlds.push(w); return w; };
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });
const codes = (w: ImporterWorld, id: string): string[] => w.run(id).warnings.map((x) => x.code);
const tagsOf = (w: ImporterWorld, itemId: string): string[] =>
  (w.fx.rows('SELECT t.name AS name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ? ORDER BY t.name', itemId) as Array<{ name: string }>).map((r) => r.name);
const bookmarkOf = (w: ImporterWorld, url: string): { id: string; url: string } =>
  (w.fx.rows('SELECT item_id AS id, url FROM bookmarks WHERE url = ?', url) as Array<{ id: string; url: string }>)[0]!;

describe('short links and dates (pure)', () => {
  it('recognises the three short-link forms and nothing else', () => {
    for (const url of [TIKTOK_SHORT, TIKTOK_SHORT_2, 'https://vt.tiktok.com/ZSabc/', 'http://VM.TikTok.com/x', 'https://tiktok.com/t/ZT1/']) expect(isTikTokShortLink(url)).toBe(true);
    for (const url of [TIKTOK_VIDEO_1, TIKTOK_VIDEO_2, 'https://vm.tiktok.com/', 'https://www.tiktok.com/', 'https://www.tiktok.com/tag/foo', 'https://evil.test/t/abc', 'https://vm.tiktok.com.evil.test/x', 'ftp://vm.tiktok.com/x', 'nope']) expect(isTikTokShortLink(url)).toBe(false);
  });

  it('TikTok dates are UTC; an ISO instant works; nonsense is null', () => {
    expect(tiktokDateOf('2024-01-02 03:04:05')).toBe('2024-01-02T03:04:05.000Z');
    expect(tiktokDateOf('2024-01-02T03:04:05Z')).toBe('2024-01-02T03:04:05.000Z');
    expect(tiktokDateOf('2024-01-02')).toBe('2024-01-02T00:00:00.000Z');
    for (const bad of ['', 'yesterday', '1999-01-01 00:00:00', '2024-13-45 99:99:99', 5, null, {}]) expect(tiktokDateOf(bad)).toBeNull();
  });
});

describe('the TikTok importer through the pipeline', () => {
  it('previews and commits the fixture: one bookmark per distinct address, the skipped lists and the short link counted', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(codes(w, id)).toEqual(['list-skipped', 'short-link-pending']);
    expect(w.run(id).warnings.find((x) => x.code === 'list-skipped')!.count).toBe(2);
    expect(w.service.preview(id).types).toEqual({ notes: 0, bookmarks: 3, files: 0 });
    await w.commit(id);
    expect(w.run(id)).toMatchObject({ state: 'committed', commit: { created: 3, failed: 0 } });
    // Nothing was fetched or resolved by the import: the short link is exactly as exported, pending.
    const short = bookmarkOf(w, TIKTOK_SHORT);
    expect(short).toBeDefined();
    expect(w.fx.rows('SELECT fetch_state AS s, final_url AS f FROM bookmarks WHERE item_id = ?', short.id)).toEqual([{ s: 'pending', f: null }]);
  });

  it('tags by list; a video in both lists is ONE bookmark with both tags and both dates', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const both = bookmarkOf(w, TIKTOK_VIDEO_1);
    expect(tagsOf(w, both.id)).toEqual(['imported:tiktok', 'tiktok', 'tiktok-favorites', 'tiktok-likes']);
    expect(tagsOf(w, bookmarkOf(w, TIKTOK_VIDEO_2).id)).toEqual(['imported:tiktok', 'tiktok', 'tiktok-likes']);
    expect(tagsOf(w, bookmarkOf(w, TIKTOK_SHORT).id)).toEqual(['imported:tiktok', 'tiktok', 'tiktok-favorites']);
    const meta = JSON.parse((w.fx.rows('SELECT source_meta FROM items WHERE id = ?', both.id)[0] as { source_meta: string }).source_meta);
    expect(meta.source).toEqual({ lists: ['favorites', 'likes'], favoritedAt: '2024-01-02T03:04:05.000Z', likedAt: '2024-01-03T10:00:00.000Z' });
    // The items are bookmarks whose title is the host (the metadata fetch replaces it later).
    expect((w.fx.rows('SELECT title, type FROM items WHERE id = ?', both.id) as Array<{ title: string; type: string }>)[0]).toEqual({ title: 'www.tiktokv.com', type: 'bookmark' });
  });

  it('the other layout: separate files under Activity/ in a zip; a README is ignored', async () => {
    const w = open();
    const id = await w.previewed(KIND, tiktokZip(), 'tiktok-data.zip');
    expect(w.service.preview(id).types.bookmarks).toBe(3);
    expect(codes(w, id)).toEqual(['short-link-pending']);
    await w.commit(id);
    expect(tagsOf(w, bookmarkOf(w, TIKTOK_VIDEO_2).id)).toContain('tiktok-likes');
    expect(tagsOf(w, bookmarkOf(w, TIKTOK_SHORT_2).id)).toContain('tiktok-favorites');
  });

  it('a section nested one level deeper (Likes and Favorites) and keys in other spellings are found', async () => {
    const w = open();
    const data = { 'Likes and Favorites': { 'Favorite Videos': { FavoriteVideoList: [{ date: '2024-02-02 00:00:00', link: TIKTOK_VIDEO_1 }] }, 'Like List': { ItemFavoriteList: [{ Date: '2024-02-03 00:00:00', Link: TIKTOK_VIDEO_2 }] } } };
    const id = await w.previewed(KIND, utf8(JSON.stringify(data)), 'user_data.json');
    expect(w.service.preview(id).types.bookmarks).toBe(2);
    expect(codes(w, id)).toEqual([]);
  });

  it('a re-run changes nothing; a later export that also favorites another video is one new version', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const again = await w.previewed(KIND, fixture.build(), fixture.fileName);
    await w.commit(again);
    expect(w.run(again).commit).toMatchObject({ created: 0, versioned: 0, unchanged: 3, failed: 0 });
    const second = await w.previewed(KIND, fixture.buildChanged(), fixture.fileName);
    await w.commit(second);
    expect(w.run(second).commit).toMatchObject({ created: 0, versioned: 1, unchanged: 2, failed: 0 });
    expect(tagsOf(w, bookmarkOf(w, TIKTOK_VIDEO_2).id)).toContain('tiktok-favorites');
    expect(w.fx.rows('SELECT COUNT(*) AS n FROM bookmarks')[0]).toEqual({ n: 3 });
  });

  it('warnings carry no address and no date', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    const serialized = JSON.stringify(w.run(id).warnings);
    for (const secret of ['tiktok', 'ZMabc123', '7000000000000000001', '2024-01', 'Funny', 'shop.example']) expect(serialized).not.toContain(secret);
  });
});

describe('hostile exports', () => {
  it('deep nesting, wrong types, huge lists and non-web links are ordinary content', async () => {
    const w = open();
    const deep = `{"Activity":${'{"x":'.repeat(30_000)}[]${'}'.repeat(30_000)}}`;
    const wrong = { Activity: { 'Favorite Videos': { FavoriteVideoList: [null, 5, 'x', [], { Link: 5 }, { Link: 'javascript:alert(1)' }, { Link: 'ftp://x/y' }, { Link: TIKTOK_VIDEO_1, Date: { a: 1 } }] }, 'Like List': 'nope', Shopping: 7 } };
    const huge = { Activity: { 'Like List': { ItemFavoriteList: Array.from({ length: 20_000 }, (_, n) => ({ Date: '2024-01-01 00:00:00', Link: `https://www.tiktokv.com/share/video/${8_000_000_000_000_000_000n + BigInt(n)}/` })) } } };
    const zip = zipSync({ 'a/deep.json': utf8(deep), 'b/wrong.json': utf8(JSON.stringify(wrong)), 'c/huge.json': utf8(JSON.stringify(huge)), 'd/broken.json': utf8('{"Activity": [') });
    const id = await w.previewed(KIND, zip, 'x.zip');
    expect(w.run(id)).toMatchObject({ state: 'previewed' });
    // 20,000 likes plus the one good favorite; the junk entries are skipped.
    expect(w.service.preview(id).types.bookmarks).toBe(20_001);
    expect(codes(w, id)).toEqual(expect.arrayContaining(['entry-skipped', 'entry-unreadable']));
  }, 60_000);

  it('the entry cap keeps the first entries and says so', async () => {
    const w = open(createImporterRegistry([createTikTokImporter({ entriesMax: 5 })]));
    const links = Array.from({ length: 12 }, (_, n) => ({ Date: '2024-01-01 00:00:00', Link: `https://www.tiktokv.com/share/video/70000000000000000${String(n).padStart(2, '0')}/` }));
    const id = await w.previewed(KIND, utf8(JSON.stringify({ Activity: { 'Like List': { ItemFavoriteList: links } } })), 'x.json');
    expect(w.service.preview(id).types.bookmarks).toBe(5);
    expect(codes(w, id)).toContain('message-limit');
  });

  it('a file over the read cap, one that is not JSON, and an export with no list are single warnings, never a failed run', async () => {
    const capped = open(createImporterRegistry([createTikTokImporter({ jsonMaxBytes: 50 })]));
    const a = await capped.previewed(KIND, utf8(JSON.stringify(tiktokUserData())), 'x.json');
    expect(codes(capped, a)).toEqual(expect.arrayContaining(['content-refused']));
    const w = open();
    const b = await w.previewed(KIND, utf8('not json'), 'x.json');
    expect(codes(w, b)).toEqual(['entry-unreadable']);
    const c = await w.previewed(KIND, utf8(JSON.stringify({ Profile: { name: 'x' } })), 'x.json');
    expect(w.run(c)).toMatchObject({ state: 'previewed', staged: { items: 0 } });
    expect(codes(w, c)).toEqual(['entry-unreadable']);
  });
});
