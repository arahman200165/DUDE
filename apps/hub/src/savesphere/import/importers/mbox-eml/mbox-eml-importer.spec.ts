import { afterEach, describe, expect, it } from 'vitest';
import { htmlMessage, nestedBomb, parsedMail, rawFor, textMessage } from '../../../mail/mail-fixtures.js';
import { createMailCaptureService } from '../../../mail/mail-capture-service.js';
import { createImporterRegistry } from '../../importer-registry.js';
import { IMPORTER_FIXTURES, importerWorld, mailFixtureMessages, mboxOf, zipOfBytes } from '../importer-fixtures.js';
import type { ImporterWorld } from '../importer-fixtures.js';
import { createMboxEmlImporter } from './mbox-eml-importer.js';
import { splitMbox } from './mbox-split.js';
import type { MboxPiece } from './mbox-split.js';

/**
 * The mbox and eml importer (32-SS3, Milestone 915): the mbox splitter (mboxrd escapes, separators, caps, chunk boundaries), then the importer through the real pipeline and the REAL mail parser: threads inside
 * the archive, sections in date order, attachments and the raw originals, the Message-ID identity (idempotent re-run, a re-export with a new reply is a new version, a thread the mail pipeline already holds is
 * adopted), and the hostile cases (a MIME bomb, an oversize message, the message cap, the memory budget), each one a warning and never a failed run. Every message here is invented.
 */
const KIND = 'mbox-eml';
const fixture = IMPORTER_FIXTURES.find((f) => f.kind === KIND)!;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const worlds: ImporterWorld[] = [];
const open = (registry?: ReturnType<typeof createImporterRegistry>): ImporterWorld => { const w = importerWorld(registry); worlds.push(w); return w; };
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });
const registryOf = (overrides: Parameters<typeof createMboxEmlImporter>[0]): ReturnType<typeof createImporterRegistry> => createImporterRegistry([createMboxEmlImporter(overrides)]);

async function split(input: Uint8Array | string, size = 0, messageMaxBytes = 1024 * 1024): Promise<MboxPiece[]> {
  const bytes = typeof input === 'string' ? utf8(input) : input;
  const chunks = (async function* (): AsyncGenerator<Uint8Array> {
    if (size <= 0) { yield bytes; return; }
    for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
  })();
  const out: MboxPiece[] = [];
  for await (const piece of splitMbox(chunks, { messageMaxBytes })) out.push(piece);
  return out;
}
const text = (piece: MboxPiece): string => (piece.oversize ? '<oversize>' : piece.raw.toString('utf8'));

describe('mbox splitter', () => {
  const FILE = 'From a@x.test Tue Dec  8 10:00:00 2026\nSubject: one\n\nbody one\n\nFrom b@x.test Wed Dec  9 11:00:00 2026\nSubject: two\n\nbody two\n';

  it('splits on separator lines, drops the separator and the blank line before the next one, and keeps the separator date', async () => {
    const pieces = await split(FILE);
    expect(pieces.map(text)).toEqual(['Subject: one\n\nbody one\n', 'Subject: two\n\nbody two\n']);
    expect(pieces.map((p) => p.separatorDate)).toEqual(['2026-12-08T10:00:00.000Z', '2026-12-09T11:00:00.000Z']);
  });

  it('reads the same messages whatever the chunk size (a separator or a line cut across chunks)', async () => {
    const whole = (await split(FILE)).map(text);
    for (const size of [1, 2, 3, 7, 16, 50]) expect((await split(FILE, size)).map(text)).toEqual(whole);
  });

  it('undoes mboxrd escaping: one > comes off any >*From line, and a From line without a separator shape or a blank line before it is body', async () => {
    const file = 'From a@x.test Tue Dec  8 10:00:00 2026\nSubject: s\n\n>From here\n>>From there\nFrom now on we say hi\n\nFrom c@x.test Tue Dec  8 10:00:00 2026 stays body (no blank line before? there is one)\n'
      + 'From d@x.test Tue Dec  8 10:00:00 2026\nnot a separator, no blank line before\n';
    const pieces = (await split(file)).map(text);
    expect(pieces).toHaveLength(2);
    // The first message holds the unescaped lines; "From now on" never was an escape and is not a separator.
    expect(pieces[0]).toContain('From here\n>From there\nFrom now on we say hi\n');
    // The second begins at the real separator; the line without a blank line before it stayed in its body.
    expect(pieces[1]).toContain('From d@x.test Tue Dec  8 10:00:00 2026\nnot a separator');
  });

  it('keeps CRLF line endings byte for byte and handles a file with no separator as one message', async () => {
    const crlf = await split('Subject: x\r\n\r\nbody\r\n');
    expect(crlf.map(text)).toEqual(['Subject: x\r\n\r\nbody\r\n']);
    expect(await split('')).toEqual([]);
    expect(await split('\n\n')).toEqual([]);
  });

  it('a message over the cap is reported oversize without being held, and the next message still arrives; a single huge line counts', async () => {
    const big = `From a@x.test Tue Dec  8 10:00:00 2026\nSubject: big\n\n${'x'.repeat(5000)}\n\nFrom b@x.test Tue Dec  8 10:00:00 2026\nSubject: ok\n\nfine\n`;
    const pieces = await split(big, 0, 1000);
    expect(pieces.map(text)).toEqual(['<oversize>', 'Subject: ok\n\nfine\n']);
    const longLine = await split(`From a@x.test Tue Dec  8 10:00:00 2026\nSubject: big\n\n${'y'.repeat(20_000)}`, 4096, 1000);
    expect(longLine.map(text)).toEqual(['<oversize>']);
  });
});

describe('mbox and eml fixture through the pipeline', () => {
  it('previews three threads: the reply chain is one note, the HTML mail and the message without an id are their own; the repeat is a warning', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    expect(w.run(id)).toMatchObject({ state: 'previewed', staged: { items: 3, attachments: 6 }, error: null });
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['duplicate-source-id']);
    const preview = w.service.preview(id);
    expect(preview.types).toEqual({ notes: 3, bookmarks: 0, files: 0 });
    expect(preview.sample.map((s) => s.title).sort()).toEqual(['Anonymous note', 'Project plan', 'Your receipt']);
  });

  it('commits one note per thread with a section per message in date order, converted bodies, links and attachments', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    await w.commit(id);
    expect(w.run(id)).toMatchObject({ state: 'committed', commit: { created: 3, failed: 0 } });

    const thread = w.itemByTitle('Project plan');
    const body = w.textOf(thread.id);
    const headings = body.split('\n').filter((line) => line.startsWith('## '));
    expect(headings).toHaveLength(3);
    expect(headings[0]).toContain('alice@example.test');
    expect(headings[1]).toContain('bob@example.test');
    expect(headings[2]).toContain('alice@example.test');
    expect(body.indexOf('Hello team')).toBeLessThan(body.indexOf('see'));
    expect(body.indexOf('see')).toBeLessThan(body.indexOf('Agreed.'));
    // The mboxrd-escaped body line is back to what the sender wrote, and a text part is never read as Markdown.
    expect(body).toContain('From the desk of Alice');
    expect(body).toContain('\\- one');
    // The HTML part of the reply went through the allowlist converter.
    expect(body).toContain('**see**');
    // The reply's attachment is listed with a link to its blob.
    const files = w.fx.rows('SELECT name, media_type, blob_sha256 FROM attachments WHERE item_id = ? ORDER BY name', thread.id) as Array<{ name: string; media_type: string; blob_sha256: string }>;
    expect(files.map((f) => f.media_type).sort()).toEqual(['image/png', 'message/rfc822', 'message/rfc822', 'message/rfc822']);
    const png = files.find((f) => f.media_type === 'image/png')!;
    expect(body).toContain(`/api/v1/savesphere/blobs/${png.blob_sha256}`);
    expect(png.name).toBe('plan.png');

    const meta = JSON.parse((w.fx.rows('SELECT source_meta FROM items WHERE id = ?', thread.id)[0] as { source_meta: string }).source_meta);
    expect(meta.source).toMatchObject({ mail: true, messageId: 'a1@example.test', threadKey: 'a1@example.test', messageCount: 3, from: 'alice@example.test', messageIds: ['a1@example.test', 'a2@example.test', 'a3@example.test'] });
    expect(meta.import).toMatchObject({ kind: KIND, sourceId: 'a1@example.test' });

    const receipt = w.textOf(w.itemByTitle('Your receipt').id);
    expect(receipt).toContain('Receipt');
    expect(receipt).toContain('https://example.test/r/1');
    expect(receipt).not.toContain('alert(1)');
    // The message without a Message-ID got a hash id and a note of its own.
    const anon = JSON.parse((w.fx.rows('SELECT source_meta FROM items WHERE title = ?', 'Anonymous note')[0] as { source_meta: string }).source_meta);
    expect(anon.import.sourceId).toMatch(/^no-id-[0-9a-f]{40}@dude\.invalid$/);
  });

  it('imported mail skips the inbox and lands in the import collection', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    expect(w.fx.rows("SELECT COUNT(*) AS n FROM items WHERE type = 'note' AND inbox_at IS NOT NULL AND (source_meta LIKE '%\"mail\":true%')")).toEqual([{ n: 0 }]);
    expect(w.fx.rows("SELECT COUNT(*) AS n FROM collection_members ci JOIN items i ON i.id = ci.item_id WHERE i.title = 'Project plan'")).toEqual([{ n: 1 }]);
  });

  it('a re-run is a no-op; a re-export with one more reply is a new version of the same note', async () => {
    const w = open();
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    const thread = w.itemByTitle('Project plan');
    const again = await w.previewed(KIND, fixture.build(), fixture.fileName);
    await w.commit(again);
    expect(w.run(again).commit).toMatchObject({ created: 0, versioned: 0, unchanged: 3 });
    const grown = await w.previewed(KIND, fixture.buildChanged(), fixture.fileName);
    await w.commit(grown);
    expect(w.run(grown).commit).toMatchObject({ created: 0, versioned: 1, unchanged: 2, failed: 0 });
    expect(w.titles().filter((t) => t === 'Project plan')).toHaveLength(1);
    expect(w.textOf(thread.id)).toContain('One more reply.');
  });

  it('warnings carry no content: no address, subject or text, only a short hash', async () => {
    const w = open();
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    const serialized = JSON.stringify(w.run(id).warnings);
    for (const secret of ['example.test', 'Project', 'Alice', 'a1@', 'plan']) expect(serialized).not.toContain(secret);
    expect(w.run(id).warnings[0]!.sourceIds[0]).toMatch(/^m-[0-9a-f]{12}$/);
  });
});

describe('mbox and eml inputs', () => {
  it('a single .eml, a zip of .eml files (a reply that comes before its root still joins the thread) and an mbox in a zip', async () => {
    const [root, reply, third] = mailFixtureMessages();
    const w = open();
    const single = await w.previewed(KIND, root!, 'one.eml');
    expect(w.run(single)).toMatchObject({ state: 'previewed', staged: { items: 1 } });

    const zip = zipOfBytes({ 'inbox/reply.eml': reply!, 'inbox/root.eml': root!, 'inbox/third.eml': third!, '__MACOSX/._root.eml': utf8('junk'), 'readme.txt': utf8('hello') });
    const id = await w.previewed(KIND, zip, 'export.zip');
    expect(w.run(id)).toMatchObject({ staged: { items: 1 } });
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['entry-skipped']);

    const nested = await w.previewed(KIND, zipOfBytes({ 'Takeout/All mail.mbox': mboxOf(mailFixtureMessages()) }), 'takeout.zip');
    expect(w.run(nested).staged.items).toBe(3);
  });

  it('an mbox with an unlabelled name is recognised by its first line, and a message with no separator is read as a message', async () => {
    const w = open();
    const asMbox = await w.previewed(KIND, mboxOf(mailFixtureMessages()), 'mail.bin');
    expect(w.run(asMbox).staged.items).toBe(3);
    const asEml = await w.previewed(KIND, textMessage('hello', { messageId: '<x1@example.test>', subject: 'Plain' }), 'mail.bin');
    expect(w.run(asEml).staged.items).toBe(1);
  });

  it('a Gmail-style mailbox (separator with a numeric id, CRLF bodies) imports', async () => {
    const w = open();
    const file = Buffer.from(mboxOf([textMessage('one', { messageId: '<g1@example.test>', subject: 'G one' }), textMessage('two', { messageId: '<g2@example.test>', subject: 'G two' })], 'Mon Jan 01 00:00:00 +0000 2018')).toString('utf8');
    const id = await w.previewed(KIND, utf8(file.replace(/From sender@example.test/g, 'From 1234567890123456789@xxx')), 'All mail.mbox');
    expect(w.run(id).staged.items).toBe(2);
  });
});

describe('mbox and eml hostile and bounded input', () => {
  it('a MIME bomb, a message the parser rejects, is ONE warning and the other messages import', async () => {
    const w = open();
    const bomb = nestedBomb(300);
    const id = await w.previewed(KIND, mboxOf([textMessage('fine', { messageId: '<ok1@example.test>', subject: 'Fine' }), bomb, textMessage('also fine', { messageId: '<ok2@example.test>', subject: 'Also fine' })]), 'm.mbox');
    expect(w.run(id)).toMatchObject({ state: 'previewed', staged: { items: 2 }, error: null });
    expect(w.run(id).warnings).toMatchObject([{ code: 'message-unparseable', count: 1 }]);
    expect(JSON.stringify(w.run(id).warnings)).not.toContain('bomb');
  });

  it('a message over the size cap is a warning and the rest of the mailbox imports (mbox, eml in a zip, a lone eml)', async () => {
    const registry = registryOf({ messageMaxBytes: 4000 });
    const w = open(registry);
    const small = textMessage('ok', { messageId: '<s1@example.test>', subject: 'Small' });
    const big = textMessage('z'.repeat(8000), { messageId: '<big@example.test>', subject: 'Big' });
    const mbox = await w.previewed(KIND, mboxOf([small, big]), 'm.mbox');
    expect(w.run(mbox)).toMatchObject({ state: 'previewed', staged: { items: 1 } });
    expect(w.run(mbox).warnings.map((x) => x.code)).toEqual(['message-too-large']);
    const zip = await w.previewed(KIND, zipOfBytes({ 'a.eml': small, 'b.eml': big }), 'z.zip');
    expect(w.run(zip)).toMatchObject({ state: 'previewed', staged: { items: 1 } });
    expect(w.run(zip).warnings.map((x) => x.code)).toEqual(['message-too-large']);
    const lone = await w.previewed(KIND, big, 'big.eml');
    expect(w.run(lone)).toMatchObject({ state: 'previewed', staged: { items: 0 } });
    expect(w.run(lone).warnings.map((x) => x.code)).toEqual(['message-too-large']);
  });

  it('the production cap is the pipeline\'s 25 MiB', async () => {
    const { MAIL_IMPORT_DEFAULT_LIMITS } = await import('./mbox-eml-importer.js');
    expect(MAIL_IMPORT_DEFAULT_LIMITS.messageMaxBytes).toBe(25 * 1024 * 1024);
  });

  it('messages past the message-count cap are one warning', async () => {
    const w = open(registryOf({ maxMessages: 2 }));
    const messages = [1, 2, 3, 4].map((n) => textMessage(`m${n}`, { messageId: `<c${n}@example.test>`, subject: `C ${n}` }));
    const id = await w.previewed(KIND, mboxOf(messages), 'm.mbox');
    expect(w.run(id).staged.items).toBe(2);
    expect(w.run(id).warnings).toMatchObject([{ code: 'message-limit', count: 1 }]);
  });

  it('past the memory budget the oldest threads leave early, and a later reply continues in a second note (thread-split)', async () => {
    const w = open(registryOf({ retainMaxBytes: 1500 }));
    const root = textMessage('root '.repeat(60), { messageId: '<t1@example.test>', subject: 'Long thread', date: 'Mon, 04 Mar 2024 09:00:00 +0000' });
    const other = textMessage('other '.repeat(60), { messageId: '<t2@example.test>', subject: 'Other', date: 'Mon, 04 Mar 2024 09:30:00 +0000' });
    const reply = textMessage('late reply', { messageId: '<t3@example.test>', inReplyTo: '<t1@example.test>', references: '<t1@example.test>', subject: 'Re: Long thread', date: 'Mon, 04 Mar 2024 10:00:00 +0000' });
    const id = await w.previewed(KIND, mboxOf([root, other, reply]), 'm.mbox');
    expect(w.run(id).staged.items).toBe(3);
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['thread-split']);
    await w.commit(id);
    const ids = (w.fx.rows("SELECT json_extract(source_meta, '$.import.sourceId') AS s FROM items WHERE title = 'Long thread' ORDER BY s") as Array<{ s: string }>).map((r) => r.s);
    expect(ids).toEqual(['t1@example.test', 't1@example.test~2']);
  });

  it('a body over the section cap is a one-line stub and the original message is attached', async () => {
    const w = open(registryOf({ bodyMaxBytes: 100 }));
    const id = await w.previewed(KIND, htmlMessage(`<p>${'long '.repeat(100)}</p>`, { messageId: '<l1@example.test>', subject: 'Long body' }), 'l.eml');
    await w.commit(id);
    const item = w.itemByTitle('Long body');
    expect(w.textOf(item.id)).toContain('too large to show');
    expect(w.fx.rows('SELECT media_type FROM attachments WHERE item_id = ?', item.id)).toEqual([{ media_type: 'message/rfc822' }]);
  });

  it('a hostile subject and sender cannot become Markdown or HTML in the heading', async () => {
    const w = open();
    const hostile = textMessage('body', { messageId: '<h1@example.test>', subject: '# [x](javascript:alert(1)) <img src=x onerror=alert(1)>', from: '"<b>Evil</b>" <evil@example.test>' });
    await w.commit(await w.previewed(KIND, hostile, 'h.eml'));
    const rows = w.fx.rows('SELECT id FROM items') as Array<{ id: string }>;
    const body = w.textOf(rows.find((r) => w.textOf(r.id).includes('evil@example.test'))!.id);
    expect(body.split('\n').filter((line) => line.startsWith('## '))).toHaveLength(1);
    expect(body).not.toMatch(/(?<!\\)\]\(javascript:/);
    expect(w.fx.rows('SELECT 1 AS x FROM links')).toEqual([]);
  });
});

describe('mail already captured by the pipeline', () => {
  async function capture(w: ImporterWorld, messageId: string, subject: string): Promise<string> {
    const service = createMailCaptureService(w.fx.ctx, { items: w.fx.items, attachments: w.fx.attachments, docs: w.fx.docs, blobs: w.fx.blobs });
    const mail = parsedMail({ messageId, subject });
    const outcome = await service.capture({ parsed: mail, raw: rawFor(mail), channel: 'mail-forward' });
    return outcome.result.itemId;
  }

  it('a thread whose Message-IDs are ALL in one live note the pipeline made is adopted, not copied; a re-run then skips it', async () => {
    const w = open();
    const held = await capture(w, 'b1@example.test', 'Your receipt');
    const id = await w.previewed(KIND, fixture.build(), fixture.fileName);
    await w.commit(id);
    expect(w.run(id).commit).toMatchObject({ created: 2, unchanged: 1, failed: 0 });
    expect(w.titles().filter((t) => t === 'Your receipt')).toHaveLength(1);
    expect(w.fx.rows("SELECT item_id FROM import_sources WHERE source_kind = 'mbox-eml' AND source_id = 'b1@example.test'")).toEqual([{ item_id: held }]);
    // The adopted note was not touched: no import tag, no import metadata.
    expect(w.fx.rows('SELECT 1 AS x FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ? AND t.name LIKE ?', held, 'imported:%')).toEqual([]);
    const again = await w.previewed(KIND, fixture.build(), fixture.fileName);
    await w.commit(again);
    expect(w.run(again).commit).toMatchObject({ created: 0, unchanged: 3 });
  });

  it('a thread the pipeline holds only in part is imported whole, as its own note (recorded: the import never merges into a pipeline note)', async () => {
    const w = open();
    await capture(w, 'a1@example.test', 'Project plan');
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    expect(w.titles().filter((t) => t === 'Project plan')).toHaveLength(2);
  });

  it('a pipeline note in the trash does not count: the thread is imported', async () => {
    const w = open();
    const held = await capture(w, 'b1@example.test', 'Your receipt');
    w.fx.db.prepare("UPDATE items SET trashed_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(held);
    await w.commit(await w.previewed(KIND, fixture.build(), fixture.fileName));
    expect(w.fx.rows("SELECT COUNT(*) AS n FROM items WHERE title = 'Your receipt' AND trashed_at IS NULL")).toEqual([{ n: 1 }]);
  });
});
