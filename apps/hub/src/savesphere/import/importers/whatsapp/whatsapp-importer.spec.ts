import { afterEach, describe, expect, it } from 'vitest';
import { IMPORTER_FIXTURES, PNG_1X1, importerWorld, whatsappAndroidChat, whatsappIosChat, zipOfBytes } from '../importer-fixtures.js';
import type { ImporterWorld } from '../importer-fixtures.js';
import { chatNameOf, createWhatsAppImporter } from './whatsapp-importer.js';
import { createImporterRegistry } from '../../importer-registry.js';
import { parseWhatsAppChat } from './whatsapp-parse.js';

/**
 * The WhatsApp importer (32-SS3, Milestone 915): the date-format detection of both locale families and its ambiguity rules (pure parser), then the importer through the real pipeline: one conversation note per
 * chat, links as bookmarks, media as attachments, an idempotent re-run, an appended export as a new version of the same note, a huge chat as a file item, and the privacy rule (warnings carry no content). Every
 * chat here is invented.
 */
const KIND = 'whatsapp';
const fixture = IMPORTER_FIXTURES.find((f) => f.kind === KIND)!;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const worlds: ImporterWorld[] = [];
const open = (registry?: ReturnType<typeof createImporterRegistry>): ImporterWorld => { const w = importerWorld(registry); worlds.push(w); return w; };
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });
const ats = (text: string): Array<string | null> => parseWhatsAppChat(text)!.messages.map((m) => m.at);

describe('WhatsApp date and line formats', () => {
  it('Android, day first: a day above 12 decides, 24 hour clock, system lines have no sender', () => {
    const chat = parseWhatsAppChat(whatsappAndroidChat())!;
    expect(chat).toMatchObject({ order: 'dmy', guessed: false });
    expect(chat.messages[0]).toMatchObject({ at: '2024-03-12T14:05:00', sender: null, system: true });
    expect(chat.messages[2]).toMatchObject({ at: '2024-03-13T09:10:00', sender: 'Alice', system: false });
    // A multi-line message is one message.
    expect(chat.messages[3]!.lines).toEqual(['first line', 'second line', '- third line that starts with a dash']);
  });

  it('iOS, month first: brackets, seconds, 12 hour clock with PM, a left-to-right mark before media and system lines', () => {
    const chat = parseWhatsAppChat(whatsappIosChat())!;
    expect(chat.order).toBe('mdy');
    expect(chat.guessed).toBe(false);
    expect(chat.messages.map((m) => m.at)).toEqual(['2024-03-12T14:05:33', '2024-03-12T14:06:10', '2024-03-13T09:10:00', '2024-03-13T09:11:00']);
    expect(chat.messages[0]).toMatchObject({ system: true, sender: null });
    expect(chat.messages[2]!.lines[0]).toBe('<attachment: 00000012-PHOTO-2024-03-13-09-10-00.jpg>');
  });

  it('12 AM is midnight and 12 PM is noon, with a narrow no-break space before the marker', () => {
    expect(ats('[3/13/24, 12:05:00 AM] A: x\n[3/13/24, 12:05:00 PM] A: y')).toEqual(['2024-03-13T00:05:00', '2024-03-13T12:05:00']);
    expect(ats('3/13/24, 12:05 am - A: x\n3/13/24, 1:05 pm - A: y')).toEqual(['2024-03-13T00:05:00', '2024-03-13T13:05:00']);
  });

  it('dots, dashes and a year first all parse; no comma and a dash variant of the separator too', () => {
    expect(ats('12.03.2024, 14:05 - A: x\n13.03.2024, 14:05 - A: y')).toEqual(['2024-03-12T14:05:00', '2024-03-13T14:05:00']);
    expect(ats('[13.03.24, 14:05:33] A: x')).toEqual(['2024-03-13T14:05:33']);
    expect(parseWhatsAppChat('2024-03-12, 14:05 - A: x\n2024-03-13, 14:05 - A: y')).toMatchObject({ order: 'ymd', guessed: false });
    expect(ats('13/03/2024 14:05 – A: x')).toEqual(['2024-03-13T14:05:00']);
  });

  it('day above 12 in the SECOND position means month first, and mixed evidence falls back to chronology', () => {
    expect(parseWhatsAppChat('1/13/24, 10:00 - A: x\n1/14/24, 10:00 - A: y')).toMatchObject({ order: 'mdy', guessed: false });
  });

  it('with no day above 12 the order that keeps the chat chronological wins; a single jump is flagged as a guess', () => {
    const text = '10/01/24, 10:00 - A: x\n11/01/24, 10:00 - A: y\n12/01/24, 10:00 - A: z\n01/02/24, 10:00 - A: w';
    expect(parseWhatsAppChat(text)).toMatchObject({ order: 'dmy', guessed: true });
    // Several jumps under the other order are not a guess.
    const long = ['10/01/24', '11/01/24', '12/01/24', '01/02/24', '02/02/24', '03/02/24', '04/02/24', '05/02/24', '06/02/24'].map((d) => `${d}, 10:00 - A: x`).join('\n');
    expect(parseWhatsAppChat(long)).toMatchObject({ order: 'dmy' });
  });

  it('when nothing decides, a 12 hour clock suggests month first and a 24 hour clock day first, both flagged', () => {
    expect(parseWhatsAppChat('3/4/24, 10:00 AM - A: x')).toMatchObject({ order: 'mdy', guessed: true });
    expect(parseWhatsAppChat('03/04/24, 10:00 - A: x')).toMatchObject({ order: 'dmy', guessed: true });
  });

  it('an impossible date in a line is kept as a message without a date', () => {
    const chat = parseWhatsAppChat('13/03/2024, 10:00 - A: x\n31/02/2024, 10:00 - A: y')!;
    expect(chat.messages.map((m) => m.at)).toEqual(['2024-03-13T10:00:00', null]);
  });

  it('text with no chat line is not a chat', () => {
    expect(parseWhatsAppChat('just a note\nwith lines')).toBeNull();
  });

  it('a system line that quotes a subject with a colon is not split into a sender', () => {
    const chat = parseWhatsAppChat('13/03/2024, 10:00 - Alice changed the subject to "Trip: 2024"')!;
    expect(chat.messages[0]).toMatchObject({ sender: null, system: true });
  });

  it('chat names come from the file, the folder or the upload', () => {
    expect(chatNameOf('WhatsApp Chat with Dana (1).txt', null)).toEqual({ name: 'Dana', matched: true });
    expect(chatNameOf('_chat.txt', 'WhatsApp Chat - Eli.zip')).toEqual({ name: 'Eli', matched: true });
    expect(chatNameOf('WhatsApp Chat - Fay/_chat.txt', null)).toEqual({ name: 'Fay', matched: true });
    expect(chatNameOf('notes.txt', null)).toEqual({ name: 'notes', matched: false });
  });
});

describe('WhatsApp importer through the pipeline', () => {
  it('commits one note per chat, the links as bookmarks and the media as attachments', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['attachment-missing']);
    await w.commit(id);
    expect(w.run(id)).toMatchObject({ state: 'committed', commit: { created: 3, failed: 0 } });
    const note = w.itemByTitle('WhatsApp chat with Trip');
    expect(note.type).toBe('note');
    const text = w.textOf(note.id);
    expect(text).toContain('## 2024-03-13');
    expect(text).toContain('**Alice**');
    expect(text).toContain('Morning!');
    // The multi-line message keeps its lines (a hard break) and the dash line is text, not a list.
    expect(text).toMatch(/first line\\?\s*\n?\s*second line/);
    expect(text).toContain('third line that starts with a dash');
    expect(text).toContain('media omitted');
    expect(text).toContain('IMG-20240314-WA0009.jpg (not in the export)');
    // The encryption notice is dropped and a system line is kept.
    expect(text).not.toContain('end-to-end');
    expect(text).toContain('created group');
    // The image is an attachment and an `[image: name]` link.
    const attachments = w.fx.rows('SELECT name, media_type, blob_sha256 FROM attachments WHERE item_id = ?', note.id) as Array<{ name: string; media_type: string; blob_sha256: string }>;
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ name: 'IMG-20240313-WA0001.jpg', media_type: 'image/png' });
    expect(text).toContain(`[image: IMG-20240313-WA0001.jpg](/api/v1/savesphere/blobs/${attachments[0]!.blob_sha256})`);
    // Links: one bookmark per normalized address (the second mention is the same address).
    const bookmarks = w.fx.rows("SELECT i.title AS title, b.normalized_url AS url, b.fetch_state AS state FROM items i JOIN bookmarks b ON b.item_id = i.id ORDER BY b.normalized_url") as Array<{ title: string; url: string; state: string }>;
    expect(bookmarks.map((b) => [b.url, b.state])).toEqual([['https://example.test/b', 'pending'], ['https://example.test/trip?id=2', 'pending']]);
    const meta = JSON.parse((w.fx.rows('SELECT source_meta FROM items WHERE id = ?', note.id)[0] as { source_meta: string }).source_meta);
    expect(meta.source).toMatchObject({ chat: 'Trip', messageCount: 7, dateOrder: 'dmy', participants: ['Alice', 'Bob'], firstAt: '2024-03-12T14:05:00', lastAt: '2024-03-14T18:01:00' });
  });

  it('a re-run changes nothing', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const again = await w.previewed(KIND, fixture.build(), fixture.fileName);
    await w.commit(again);
    expect(w.run(again).commit).toMatchObject({ created: 0, versioned: 0, unchanged: 3, failed: 0 });
    expect(w.titles().filter((t) => t === 'WhatsApp chat with Trip')).toHaveLength(1);
  });

  it('a later export of the same chat (the same messages plus newer ones) is a new version of the same note', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const note = w.itemByTitle('WhatsApp chat with Trip');
    const second = await w.previewed(KIND, fixture.buildChanged(), fixture.fileName);
    await w.commit(second);
    expect(w.run(second).commit).toMatchObject({ created: 0, versioned: 1, unchanged: 2, failed: 0 });
    expect(w.titles().filter((t) => t === 'WhatsApp chat with Trip')).toHaveLength(1);
    expect(w.itemByTitle('WhatsApp chat with Trip').id).toBe(note.id);
    expect(w.textOf(note.id)).toContain('Appended later');
    expect(w.textOf(note.id)).toContain('## 2024-03-15');
  });

  it('a bare iOS .txt upload: the chat is named after the file, bracketed lines, attachment tags without the file are reported', async () => {
    const w = open();
    const id = await w.previewed(KIND, utf8(whatsappIosChat()), 'WhatsApp Chat - Dana.txt');
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['attachment-missing']);
    await w.commit(id);
    const note = w.itemByTitle('WhatsApp chat with Dana');
    const text = w.textOf(note.id);
    expect(text).toContain('## 2024-03-12');
    expect(text).toContain('14:06 **Alice**: Hi there');
    expect(text).toContain('00000012-PHOTO-2024-03-13-09-10-00.jpg (not in the export)');
  });

  it('an iOS zip with _chat.txt and the media: the folder or the upload names the chat, media found by name', async () => {
    const w = open();
    const zip = zipOfBytes({ '_chat.txt': utf8(whatsappIosChat()), '00000012-PHOTO-2024-03-13-09-10-00.jpg': PNG_1X1, 'unrelated.bin': utf8('not named by the chat') });
    const id = await w.previewed(KIND, zip, 'WhatsApp Chat - Eli.zip');
    expect(w.run(id).warnings).toEqual([]);
    expect(w.run(id).staged.attachments).toBe(1);
    await w.commit(id);
    expect(w.itemByTitle('WhatsApp chat with Eli').type).toBe('note');
  });

  it('media that comes before the chat in the zip is found too', async () => {
    const w = open();
    const zip = zipOfBytes({ 'IMG-20240313-WA0001.jpg': PNG_1X1, 'WhatsApp Chat with Trip.txt': utf8(whatsappAndroidChat()) });
    const id = await w.previewed(KIND, zip, 'x.zip');
    expect(w.run(id).staged.attachments).toBe(1);
  });

  it('two chats in one zip are two notes, each with its own source id', async () => {
    const w = open();
    const other = '05/03/2024, 08:00 - Zoe: hello\n13/03/2024, 08:00 - Zoe: again';
    const zip = zipOfBytes({ 'WhatsApp Chat with Trip.txt': utf8(whatsappAndroidChat()), 'WhatsApp Chat with Zoe.txt': utf8(other) });
    const id = await w.previewed(KIND, zip, 'both.zip');
    expect(w.service.preview(id).types.notes).toBe(2);
  });

  it('a chat with no readable line is reported and stages nothing; a zip with no chat is reported too', async () => {
    const w = open();
    const a = await w.previewed(KIND, utf8('not a chat\nat all'), 'x.txt');
    expect(w.run(a)).toMatchObject({ state: 'previewed', staged: { items: 0 } });
    expect(w.run(a).warnings.map((x) => x.code)).toEqual(['entry-unreadable']);
    const b = await w.previewed(KIND, zipOfBytes({ 'photo.jpg': PNG_1X1 }), 'x.zip');
    expect(w.run(b).warnings.map((x) => x.code)).toEqual(['entry-unreadable']);
  });

  it('a chat holding only the encryption notice is not a note', async () => {
    const w = open();
    const id = await w.previewed(KIND, utf8('12/03/2024, 14:05 - Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them.'), 'WhatsApp Chat with Q.txt');
    expect(w.run(id).staged.items).toBe(0);
  });

  it('a chat too large for a note (over 2 MiB of Markdown) becomes a file item with the chat text as its original, flagged; its links stay bookmarks', async () => {
    const w = open();
    const line = (n: number): string => `13/03/2024, 10:${String(n % 60).padStart(2, '0')} - Alice: ${'word '.repeat(24)}`;
    const text = `${Array.from({ length: 22_000 }, (_, n) => line(n)).join('\n')}\n13/03/2024, 11:00 - Bob: see https://example.test/big\n`;
    expect(text.length).toBeGreaterThan(2 * 1024 * 1024);
    const id = await w.previewed(KIND, utf8(text), 'WhatsApp Chat with Big.txt');
    expect(w.service.preview(id).types).toEqual({ notes: 0, bookmarks: 1, files: 1 });
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['item-too-large']);
    await w.commit(id);
    const file = w.itemByTitle('WhatsApp chat with Big');
    expect(file.type).toBe('file');
    const original = w.fx.rows("SELECT name, media_type, size FROM attachments WHERE item_id = ? AND role = 'original'", file.id) as Array<{ name: string; media_type: string; size: number }>;
    expect(original).toHaveLength(1);
    expect(original[0]).toMatchObject({ media_type: 'text/plain', name: 'WhatsApp chat with Big.txt' });
  });

  it('a chat text over the read cap is refused as one warning, not a failed run', async () => {
    const registry = createImporterRegistry([createWhatsAppImporter({ chatMaxBytes: 200 })]);
    const w = open(registry);
    const id = await w.previewed(KIND, zipOfBytes({ 'WhatsApp Chat with Trip.txt': utf8(whatsappAndroidChat()) }), 'x.zip');
    expect(w.run(id)).toMatchObject({ state: 'previewed' });
    expect(w.run(id).warnings.map((x) => x.code)).toContain('content-refused');
  });

  it('message text cannot become Markdown structure: headings, lists, code, raw HTML and block ids stay text', async () => {
    const w = open();
    const chat = [
      '13/03/2024, 10:00 - Eve: # not a heading',
      '13/03/2024, 10:01 - Eve: line one',
      '1. not a list',
      '> not a quote',
      '---',
      '13/03/2024, 10:02 - Eve: <script>alert(1)</script> `code` *bold* [link](javascript:alert(1)) ^block1',
    ].join('\n');
    const id = await w.previewed(KIND, utf8(chat), 'WhatsApp Chat with Eve.txt');
    await w.commit(id);
    const text = w.textOf(w.itemByTitle('WhatsApp chat with Eve').id);
    // The only heading is the day; the rest is paragraph text with its characters escaped.
    expect(text.split('\n').filter((line) => line.startsWith('## '))).toHaveLength(1);
    expect(text).toContain('**Eve**: # not a heading');
    expect(text).toContain('1\\. not a list');
    expect(text).toContain('\\<script\\>');
    expect(text).toContain('^block1');
    expect(w.fx.rows('SELECT 1 AS x FROM links WHERE from_item_id = (SELECT id FROM items WHERE title = ?)', 'WhatsApp chat with Eve')).toEqual([]);
  });

  it('warnings carry no content: no chat name, sender, file name or text', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    const serialized = JSON.stringify(w.run(id).warnings);
    for (const secret of ['Trip', 'Alice', 'Bob', 'IMG-2024', 'Morning', 'example.test']) expect(serialized).not.toContain(secret);
  });
});
