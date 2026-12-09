import { zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { IMPORTER_FIXTURES, importerWorld } from '../importer-fixtures.js';
import type { ImporterWorld } from '../importer-fixtures.js';
import { createImporterRegistry } from '../../importer-registry.js';
import { fixMojibake } from '../json-input.js';
import { friendThreadFiles, instagramMessage, instagramThreadFile, mojibake, savedClassic, savedLabelForm, savedMapForm } from '../social-fixtures.js';
import { createInstagramImporter } from './instagram-importer.js';
import { parseSavedFile } from './instagram-saved.js';
import { mediaKeyOf, parseThreadFile, sortOldestFirst } from './instagram-messages.js';

/**
 * The Instagram importer (32-SS3, Milestone 916): the saved-posts layouts and the repair of Instagram's text encoding (pure), then the importer through the real pipeline: saved posts as bookmarks in their
 * collections, every two-person thread as ONE conversation note (oldest first, across files), shared reels and posts as bookmarks deduplicated against the saved ones, media as attachments, group threads
 * skipped, an idempotent re-run, an extended thread as a new version, and hostile JSON (deep, huge, wrongly typed) as warnings. Every export here is invented.
 */
const KIND = 'instagram';
const fixture = IMPORTER_FIXTURES.find((f) => f.kind === KIND)!;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const worlds: ImporterWorld[] = [];
const open = (registry?: ReturnType<typeof createImporterRegistry>): ImporterWorld => { const w = importerWorld(registry); worlds.push(w); return w; };
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });
const codes = (w: ImporterWorld, id: string): string[] => w.run(id).warnings.map((x) => x.code);
const ROOT = 'export-1';

describe('the text encoding repair', () => {
  it('turns UTF-8 read as Latin-1 back into text: accents, symbols, emoji', () => {
    expect(fixMojibake(mojibake('Café — 5 € 🙂 Zoë'))).toBe('Café — 5 € 🙂 Zoë');
    // The right single quotation mark, written as the three Latin-1 characters of its UTF-8 bytes.
    expect(fixMojibake('â\u0080\u0099')).toBe('’');
  });

  it('leaves text that was fine: ASCII, real Latin-1 letters, anything above U+00FF', () => {
    expect(fixMojibake('plain text')).toBe('plain text');
    expect(fixMojibake('café')).toBe('café');
    expect(fixMojibake('Zoë 🙂 ’')).toBe('Zoë 🙂 ’');
    expect(fixMojibake('')).toBe('');
  });
});

describe('saved posts: every layout', () => {
  const urls = (root: unknown): string[] => parseSavedFile(root).posts.map((p) => p.normalized);

  it('the classic string_list_data form: normalized address, saved time, owner', () => {
    const parsed = parseSavedFile(savedClassic());
    expect(parsed.posts).toHaveLength(2);
    expect(parsed.posts[0]).toMatchObject({ normalized: 'https://www.instagram.com/p/AAA111/', savedAt: 1700000000, owner: 'creator_one', collection: null });
    expect(parsed.posts[1]).toMatchObject({ normalized: 'https://www.instagram.com/reel/BBB222/', savedAt: 1700000100, owner: 'creator_two' });
  });

  it('the string_map_data form', () => {
    expect(urls(savedMapForm())).toEqual(['https://www.instagram.com/p/AAA111/', 'https://www.instagram.com/reel/BBB222/']);
    expect(parseSavedFile(savedMapForm()).posts[0]).toMatchObject({ savedAt: 1700000000, owner: 'creator_one' });
  });

  it('the label_values form: a top-level list, the owner label, a collection label, and a profile link is not a post', () => {
    const parsed = parseSavedFile(savedLabelForm());
    expect(parsed.posts.map((p) => p.normalized)).toEqual(['https://www.instagram.com/p/AAA111/', 'https://www.instagram.com/reel/BBB222/']);
    expect(parsed.posts[0]).toMatchObject({ owner: 'creator_one', savedAt: 1700000000 });
    expect(parsed.posts[1]).toMatchObject({ collection: 'Inspiration', savedAt: 1700000100 });
  });

  it('a collections file: the header names the collection the entries after it belong to', () => {
    const parsed = parseSavedFile({
      saved_saved_collections: [
        { title: 'Collections', string_map_data: { Name: { value: 'Travel' } } },
        { title: 'a', string_map_data: { Name: { href: 'https://www.instagram.com/p/X1/', value: 'a', timestamp: 1700000000 } } },
        { title: 'Collections', string_map_data: { Name: { value: 'Food' } } },
        { title: 'b', string_map_data: { Name: { href: 'https://www.instagram.com/p/X2/', value: 'b', timestamp: 1700000001 } } },
      ],
    });
    expect(parsed.posts.map((p) => [p.normalized, p.collection])).toEqual([['https://www.instagram.com/p/X1/', 'Travel'], ['https://www.instagram.com/p/X2/', 'Food']]);
  });

  it('a timestamp in milliseconds, in a string, or out of range', () => {
    const parsed = parseSavedFile({ saved_saved_media: [
      { string_list_data: [{ href: 'https://www.instagram.com/p/M1/', timestamp: 1700000000000 }] },
      { string_list_data: [{ href: 'https://www.instagram.com/p/M2/', timestamp: '1700000000' }] },
      { string_list_data: [{ href: 'https://www.instagram.com/p/M3/', timestamp: 5 }] },
    ] });
    expect(parsed.posts.map((p) => p.savedAt)).toEqual([1700000000, 1700000000, null]);
  });

  it('wrong types and non-web addresses are skipped, not fatal', () => {
    const parsed = parseSavedFile({ saved_saved_media: [null, 5, 'x', [], { string_list_data: 'no' }, { string_list_data: [{ href: 'javascript:alert(1)' }, { href: 'ftp://x/y' }, null, 7] }, { string_list_data: [{ href: 'https://www.instagram.com/p/OK/' }] }] });
    expect(parsed.posts.map((p) => p.normalized)).toEqual(['https://www.instagram.com/p/OK/']);
    expect(parsed.skipped).toBeGreaterThan(0);
    expect(parseSavedFile({ unrelated: [] }).notSaved).toBe(true);
    expect(parseSavedFile('text').notSaved).toBe(true);
  });
});

describe('threads (pure)', () => {
  it('messages sort oldest first across files; equal times keep the thread order', () => {
    const a = parseThreadFile({ participants: [{ name: 'A' }, { name: 'B' }], messages: [{ sender_name: 'A', timestamp_ms: 1_710_000_000_500, content: 'second' }, { sender_name: 'B', timestamp_ms: 1_710_000_000_500, content: 'also second but listed first' }] }, 1)!;
    const b = parseThreadFile({ participants: [{ name: 'A' }, { name: 'B' }], messages: [{ sender_name: 'A', timestamp_ms: 1_710_000_000_000, content: 'first' }] }, 2)!;
    // Within one file the list is newest first, so of two equal times the one listed LATER is the earlier message.
    expect(sortOldestFirst([...a.messages, ...b.messages]).map((m) => m.text)).toEqual(['first', 'also second but listed first', 'second']);
  });

  it('a media uri and an archive path meet at the messages folder, whatever the export folder is called', () => {
    expect(mediaKeyOf('Export-X/your_instagram_activity/messages/inbox/Friend_1/photos/1.JPG')).toBe(mediaKeyOf('your_instagram_activity/messages/inbox/friend_1/photos/1.jpg'));
  });

  it('anything but an object with a messages list is not a thread file', () => {
    for (const bad of [null, 5, 'x', [], {}, { messages: 'no' }, { messages: {} }]) expect(parseThreadFile(bad, 1)).toBeNull();
  });
});

describe('the Instagram importer through the pipeline', () => {
  it('previews and commits the fixture: bookmarks deduplicated, one conversation note, the group skipped', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(codes(w, id)).toEqual(['attachment-missing', 'group-thread-skipped']);
    expect(w.service.preview(id).types).toEqual({ notes: 1, bookmarks: 4, files: 0 });
    await w.commit(id);
    expect(w.run(id)).toMatchObject({ state: 'committed', commit: { created: 5, failed: 0 } });
    const bookmarks = w.fx.rows("SELECT b.normalized_url AS url, b.fetch_state AS state, i.id AS id FROM items i JOIN bookmarks b ON b.item_id = i.id ORDER BY b.normalized_url") as Array<{ url: string; state: string; id: string }>;
    expect(bookmarks.map((b) => b.url)).toEqual([
      'https://www.instagram.com/p/AAA111/', 'https://www.instagram.com/p/CCC333/', 'https://www.instagram.com/reel/BBB222/', 'https://www.instagram.com/reel/DDD444/',
    ]);
    expect(bookmarks.every((b) => b.state === 'pending')).toBe(true);
    // The saved reel is ONE bookmark although it was saved twice and shared in the chat; it keeps its collection.
    const reel = bookmarks.find((b) => b.url.endsWith('/reel/BBB222/'))!;
    const meta = JSON.parse((w.fx.rows('SELECT source_meta FROM items WHERE id = ?', reel.id)[0] as { source_meta: string }).source_meta);
    expect(meta.source).toMatchObject({ savedAt: '2023-11-14T22:15:00.000Z', owner: 'creator_two', collections: ['Recipes'], sharedBy: 'Zoë Friend' });
    const inCollection = w.fx.rows("SELECT c.name AS name FROM collection_members ci JOIN collections c ON c.id = ci.collection_id WHERE ci.item_id = ? AND c.name NOT LIKE 'Import:%'", reel.id) as Array<{ name: string }>;
    expect(inCollection.map((r) => r.name)).toEqual(['Recipes']);
  });

  it('tags the bookmarks and the note `instagram`', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const rows = w.fx.rows("SELECT COUNT(DISTINCT it.item_id) AS n FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE t.name = 'instagram'") as Array<{ n: number }>;
    expect(rows[0]!.n).toBe(5);
  });

  it('the conversation note: oldest first across both files, text repaired, Markdown inert, media an attachment', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const note = w.itemByTitle('Instagram chat with Zoë Friend');
    expect(note.type).toBe('note');
    const text = w.textOf(note.id);
    // Oldest first: the greeting (older file) comes before the shared reel (newer file).
    expect(text.indexOf('Hi Zoë')).toBeGreaterThan(-1);
    expect(text.indexOf('Hi Zoë')).toBeLessThan(text.indexOf('Look at this'));
    expect(text.indexOf('## 2024-03-09')).toBeLessThan(text.indexOf('## 2024-03-10'));
    // The mojibake is repaired in names and text, emoji included.
    expect(text).toContain('**Owner Example**');
    expect(text).toContain('**Zoë Friend**');
    expect(text).toContain('Café at 5?');
    expect(text).toContain('5 € 🙂');
    expect(text).not.toContain('Ã');
    // Text cannot become structure: only the day headings are headings.
    expect(text.split('\n').filter((line) => line.startsWith('#')).map((line) => line.replace(/ \^\w+$/, ''))).toEqual(['## 2024-03-09', '## 2024-03-10']);
    expect(text).toContain('\\*this\\*');
    // The image is an attachment and an `[image: name]` link; the missing one is text.
    const attachments = w.fx.rows('SELECT name, media_type, blob_sha256 FROM attachments WHERE item_id = ?', note.id) as Array<{ name: string; media_type: string; blob_sha256: string }>;
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ name: '111.jpg', media_type: 'image/png' });
    expect(text).toContain(`[image: 111.jpg](/api/v1/savesphere/blobs/${attachments[0]!.blob_sha256})`);
    expect(text).toContain('missing.jpg (not in the export)');
    // The shared reel is a link in the text.
    expect(text).toContain('shared [https://www.instagram.com/reel/BBB222/](https://www.instagram.com/reel/BBB222/)');
    const meta = JSON.parse((w.fx.rows('SELECT source_meta FROM items WHERE id = ?', note.id)[0] as { source_meta: string }).source_meta);
    expect(meta.source).toMatchObject({ messageCount: 5, participants: ['Owner Example', 'Zoë Friend'], box: 'inbox' });
  });

  it('a re-run changes nothing; an extended thread is a new version of the same note', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const note = w.itemByTitle('Instagram chat with Zoë Friend');
    const again = await w.previewed(KIND, fixture.build(), fixture.fileName);
    await w.commit(again);
    expect(w.run(again).commit).toMatchObject({ created: 0, versioned: 0, unchanged: 5, failed: 0 });
    const second = await w.previewed(KIND, fixture.buildChanged(), fixture.fileName);
    await w.commit(second);
    expect(w.run(second).commit).toMatchObject({ created: 0, versioned: 1, unchanged: 4, failed: 0 });
    expect(w.titles().filter((t) => t === 'Instagram chat with Zoë Friend')).toHaveLength(1);
    expect(w.itemByTitle('Instagram chat with Zoë Friend').id).toBe(note.id);
    expect(w.textOf(note.id)).toContain('One more thing');
  });

  it('media listed before or after the thread files is found; the order inside the zip does not matter', async () => {
    const w = open();
    const reversed: Record<string, Uint8Array> = {};
    for (const [path, bytes] of Object.entries(friendThreadFiles()).reverse()) reversed[path] = bytes;
    const id = await w.previewed(KIND, zipSync(reversed), 'x.zip');
    expect(w.run(id).staged.attachments).toBe(1);
  });

  it('a one-person thread is a note too; a thread whose participants are missing is judged by its senders', async () => {
    const w = open();
    const zip = zipSync({
      [`${ROOT}/messages/inbox/me_1/message_1.json`]: utf8(JSON.stringify(instagramThreadFile(['Owner Example'], [{ sender: 'Owner Example', at: 1_710_000_000_000, content: 'note to self' }], 'Owner Example'))),
      [`${ROOT}/messages/inbox/anon_2/message_1.json`]: utf8(JSON.stringify({ messages: [instagramMessage({ sender: 'A', at: 1_710_000_000_000, content: 'x' }), instagramMessage({ sender: 'B', at: 1_710_000_001_000, content: 'y' }), instagramMessage({ sender: 'C', at: 1_710_000_002_000, content: 'z' })] })),
    });
    const id = await w.previewed(KIND, zip, 'x.zip');
    expect(w.service.preview(id).types.notes).toBe(1);
    expect(codes(w, id)).toEqual(['group-thread-skipped']);
  });

  it('a single JSON file of either kind is accepted: a saved-posts file, a message file', async () => {
    const w = open();
    const saved = await w.previewed(KIND, utf8(JSON.stringify(savedMapForm())), 'saved_posts.json');
    expect(w.service.preview(saved).types).toEqual({ notes: 0, bookmarks: 2, files: 0 });
    const thread = await w.previewed(KIND, utf8(JSON.stringify(instagramThreadFile(['A', 'B'], [{ sender: 'A', at: 1_710_000_000_000, content: 'hello' }]))), 'message_1.json');
    expect(w.service.preview(thread).types).toEqual({ notes: 1, bookmarks: 0, files: 0 });
  });

  it('a thread over 2 MiB becomes a file item holding the Markdown, flagged', async () => {
    const w = open();
    const messages = Array.from({ length: 20_000 }, (_, n) => ({ sender: 'A', at: 1_710_000_000_000 + n * 1000, content: `message number ${n} ${'word '.repeat(24)}` }));
    const zip = zipSync({ [`${ROOT}/messages/inbox/big_1/message_1.json`]: utf8(JSON.stringify(instagramThreadFile(['A', 'B'], messages, 'Big'))) });
    const id = await w.previewed(KIND, zip, 'x.zip');
    expect(w.service.preview(id).types).toEqual({ notes: 0, bookmarks: 0, files: 1 });
    expect(codes(w, id)).toEqual(['item-too-large']);
  });

  it('warnings carry no content: no name, address, file name or text', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    const serialized = JSON.stringify(w.run(id).warnings);
    for (const secret of ['Owner', 'Zoë', 'Friend', 'creator', 'instagram.com', '111.jpg', 'missing.jpg', 'friend_1234567890', 'group_999', 'Café']) expect(serialized).not.toContain(secret);
  });
});

describe('hostile exports', () => {
  it('a deeply nested value, a huge array and wrong types are ordinary content: warnings or fewer items, never a failed run', async () => {
    const w = open();
    const deep = `${'['.repeat(50_000)}${']'.repeat(50_000)}`;
    const nestedObject = `${'{"a":'.repeat(20_000)}1${'}'.repeat(20_000)}`;
    const huge = JSON.stringify({ saved_saved_media: Array.from({ length: 30_000 }, (_, n) => ({ string_list_data: [{ href: `https://www.instagram.com/p/H${n}/`, timestamp: 1700000000 }] })) });
    const zip = zipSync({
      [`${ROOT}/your_instagram_activity/saved/saved_posts.json`]: utf8(huge),
      [`${ROOT}/your_instagram_activity/saved/saved_collections.json`]: utf8(deep),
      [`${ROOT}/messages/inbox/deep_1/message_1.json`]: utf8(nestedObject),
      [`${ROOT}/messages/inbox/types_2/message_1.json`]: utf8(JSON.stringify({ participants: 'nope', messages: [1, 'x', null, { sender_name: 5, timestamp_ms: 'soon', content: { a: 1 }, share: 'x', photos: 'x' }, { sender_name: 'A', timestamp_ms: 1_710_000_000_000, content: 'survivor' }] })),
      [`${ROOT}/messages/inbox/broken_3/message_1.json`]: utf8('{"messages": [ not json'),
      [`${ROOT}/messages/inbox/types_2/message_2.json`]: utf8('[1,2,3]'),
    });
    const id = await w.previewed(KIND, zip, 'x.zip');
    expect(w.run(id)).toMatchObject({ state: 'previewed' });
    expect(w.service.preview(id).types.bookmarks).toBe(30_000);
    expect(w.service.preview(id).types.notes).toBe(1);
    expect(codes(w, id)).toContain('entry-unreadable');
  }, 60_000);

  it('a JSON file over the read cap is one warning, not a failed run; a file that is not JSON at all too', async () => {
    const capped = open(createImporterRegistry([createInstagramImporter({ jsonMaxBytes: 100 })]));
    const id = await capped.previewed(KIND, zipSync({ [`${ROOT}/your_instagram_activity/saved/saved_posts.json`]: utf8(JSON.stringify(savedClassic())) }), 'x.zip');
    expect(capped.run(id)).toMatchObject({ state: 'previewed' });
    expect(codes(capped, id)).toContain('content-refused');
    const plain = open();
    const notJson = await plain.previewed(KIND, utf8('not json'), 'x.json');
    expect(codes(plain, notJson)).toEqual(['entry-unreadable']);
  });

  it('the message cap keeps the first messages and says so', async () => {
    const w = open(createImporterRegistry([createInstagramImporter({ messagesMax: 3 })]));
    const messages = Array.from({ length: 10 }, (_, n) => ({ sender: 'A', at: 1_710_000_000_000 + n * 1000, content: `m${n}` }));
    const id = await w.previewed(KIND, zipSync({ [`${ROOT}/messages/inbox/cap_1/message_1.json`]: utf8(JSON.stringify(instagramThreadFile(['A', 'B'], messages))) }), 'x.zip');
    expect(codes(w, id)).toContain('message-limit');
    expect(w.service.preview(id).types.notes).toBe(1);
  });

  it('an archive with nothing Instagram in it is one warning and stages nothing', async () => {
    const w = open();
    const id = await w.previewed(KIND, zipSync({ 'readme.txt': utf8('hello'), 'photo.jpg': utf8('x') }), 'x.zip');
    expect(w.run(id).staged.items).toBe(0);
    expect(codes(w, id)).toEqual(['entry-unreadable']);
  });
});
