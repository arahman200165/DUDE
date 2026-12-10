import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { noteStateToMarkdown } from '@dude-devtools/savesphere-doc';
import { createWorkerPool } from '../../workers/worker-pool.js';
import type { WorkerPool } from '../../workers/worker-pool.js';
import { SaveSphereError } from '../context.js';
import { openCaptureFixture } from '../capture/capture-fixture.js';
import type { CaptureFixture } from '../capture/capture-fixture.js';
import { buildTestExtractionBundle, testExtractionCommand } from '../processing/test-extraction-bundle.js';
import { PNG_BYTES, multipartMessage, nestedBomb, parsedAttachment, parsedMail, rawFor, textMessage } from './mail-fixtures.js';
import { createMailCaptureService } from './mail-capture-service.js';
import type { MailCaptureRequest, MailCaptureService } from './mail-capture-service.js';
import { createMailParser } from './mail-parser.js';
import { MAIL_ATTACHMENT_MAX_BYTES, MAIL_ATTACHMENTS_PER_MESSAGE_MAX, mailBlobHref } from './mail-types.js';
import type { ParsedMail } from './mail-types.js';

interface MailFixture extends CaptureFixture {
  mail: MailCaptureService;
  take(mail: ParsedMail, extra?: Partial<MailCaptureRequest>): ReturnType<MailCaptureService['capture']>;
}

const open: CaptureFixture[] = [];
function start(options: { hooks?: { beforeCommit?: () => void }; parse?: Parameters<typeof createMailCaptureService>[1]['parse'] } = {}): MailFixture {
  const fx = openCaptureFixture();
  open.push(fx);
  let counter = 0;
  const mail = createMailCaptureService(fx.ctx, {
    items: fx.items, attachments: fx.attachments, docs: fx.docs, blobs: fx.blobs, makeBlockId: () => `mblk${(++counter).toString(36).padStart(5, '0')}`,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }), ...(options.parse === undefined ? {} : { parse: options.parse }),
  });
  return { ...fx, mail, take: (parsed, extra = {}) => mail.capture({ parsed, raw: rawFor(parsed), channel: 'mail-forward', ...extra }) };
}
afterEach(() => { while (open.length > 0) open.pop()!.close(); });

const markdownOf = (fx: CaptureFixture, itemId: string): string => noteStateToMarkdown(fx.docs.getState(itemId).state);
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const TABLES = ['items', 'attachments', 'capture_receipts', 'capture_events', 'change_feed', 'doc_state', 'doc_updates', 'audit_outbox', 'blob_refs', 'mail_threads', 'mail_messages'] as const;
const snapshot = (fx: CaptureFixture): Record<string, number> => Object.fromEntries(TABLES.map((table) => [table, fx.count(table)]));
interface ItemRow { id: string; type: string; title: string; inbox_at: string | null; inbox_reason: string | null; source_meta: string | null; revision: number }
const itemRow = (fx: CaptureFixture, id: string): ItemRow => fx.rows<ItemRow>('SELECT id, type, title, inbox_at, inbox_reason, source_meta, revision FROM items WHERE id = ?', id)[0]!;
const first = (overrides: Partial<ParsedMail> = {}): ParsedMail => parsedMail({ messageId: 'root@example.test', subject: 'Re: Plan for Friday', body: { kind: 'plain', value: 'Can we meet at ten?' }, ...overrides });
const reply = (id: string, overrides: Partial<ParsedMail> = {}): ParsedMail => parsedMail({
  messageId: id, subject: 'Re: Plan for Friday', inReplyTo: 'root@example.test', references: ['root@example.test'], from: { name: 'Bob', address: 'bob@example.test' },
  date: '2026-12-08T11:30:00.000Z', body: { kind: 'plain', value: `Reply ${id}` }, ...overrides,
});

describe('mail capture: the first message of a thread', () => {
  it('creates ONE note in the inbox: the title is the subject without reply prefixes, the section is a heading and the body, and everything commits together', async () => {
    const fx = start();
    const outcome = await fx.take(first(), { account: 'save@dude.example.test', sourceId: 'fwd-1' });
    expect(outcome).toMatchObject({ replay: false, thread: 'new', skipped: 0, result: { channel: 'mail-forward', outcome: 'created', duplicate: false } });
    const id = outcome.result.itemId;
    expect(outcome.result.key).toMatch(/^[0-9a-f]{64}$/);

    const row = itemRow(fx, id);
    expect(row).toMatchObject({ type: 'note', title: 'Plan for Friday', inbox_reason: 'capture', inbox_at: new Date(fx.now()).toISOString() });
    expect(JSON.parse(row.source_meta!)).toEqual({
      channel: 'mail-forward', sourceId: 'fwd-1', mail: true, messageId: 'root@example.test', threadKey: 'root@example.test', account: 'save@dude.example.test', from: 'alice@example.test',
    });
    const markdown = markdownOf(fx, id);
    expect(markdown).toContain('## Alice Example <alice@example.test> · 2026-12-08 10:00 UTC · Re: Plan for Friday'.replace(/[<>]/g, (c) => `\\${c}`));
    expect(markdown).toContain('Can we meet at ten?');

    expect(fx.rows('SELECT thread_key, item_id, last_message_id FROM mail_threads')).toEqual([{ thread_key: 'root@example.test', item_id: id, last_message_id: 'root@example.test' }]);
    expect(fx.rows('SELECT message_id, thread_key, item_id FROM mail_messages')).toEqual([{ message_id: 'root@example.test', thread_key: 'root@example.test', item_id: id }]);
    expect(fx.rows('SELECT kind, channel, source FROM capture_events')).toEqual([{ kind: 'captured', channel: 'mail-forward', source: 'save@dude.example.test' }]);
    expect(fx.rows('SELECT item_id, channel, outcome FROM capture_receipts')).toEqual([{ item_id: id, channel: 'mail-forward', outcome: 'created' }]);

    // The audit row holds identifiers and counts, never an address, a subject or text.
    const audit = fx.outbox().filter((entry) => entry.event === 'savesphere.capture-received');
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!.payload_json)).toMatchObject({ itemId: id, channel: 'mail-forward', type: 'note', files: 1, thread: 'new' });
    const everything = JSON.stringify(fx.outbox());
    for (const secret of ['alice', 'example.test', 'Plan for Friday', 'Can we meet']) expect(everything).not.toContain(secret);
  });

  it('stores the raw .eml as an attachment of the note, byte for byte, and every mail attachment too', async () => {
    const fx = start();
    const pdf = new TextEncoder().encode('%PDF-1.4 pretend');
    const parsed = first({ attachments: [parsedAttachment({ filename: 'report.pdf', mimeType: 'application/pdf', content: pdf, sha256: sha(pdf) })] });
    const raw = rawFor(parsed);
    const { result } = await fx.mail.capture({ parsed, raw, channel: 'gmail', sourceId: 'g-1' });
    const attachments = fx.rows<{ name: string; media_type: string; role: string; blob_sha256: string; size: number }>('SELECT name, media_type, role, blob_sha256, size FROM attachments WHERE item_id = ? ORDER BY created_at, id', result.itemId);
    expect(attachments).toEqual([
      { name: 'Re-Plan-for-Friday.eml', media_type: 'message/rfc822', role: 'attachment', blob_sha256: sha(raw), size: raw.byteLength },
      { name: 'report.pdf', media_type: 'application/pdf', role: 'attachment', blob_sha256: sha(pdf), size: pdf.byteLength },
    ]);
    for (const hash of [sha(raw), sha(pdf)]) expect(await fx.blobs.has(hash)).toBe(true);
    // The section lists the attachment as a link to its blob (PD-182).
    expect(markdownOf(fx, result.itemId)).toContain(`[report.pdf](${mailBlobHref(sha(pdf))})`);
  });

  it('links an inline image to its attachment as [image: name] and does not list it twice', async () => {
    const fx = start();
    const png = { filename: 'logo.png', mimeType: 'image/png', contentId: 'logo@x', disposition: 'inline', content: PNG_BYTES, sha256: sha(PNG_BYTES) };
    const parsed = first({ body: { kind: 'markdown', value: `See [image: logo.png](${mailBlobHref(sha(PNG_BYTES))}) above` }, attachments: [parsedAttachment(png)] });
    const { result } = await fx.mail.capture({ parsed, raw: rawFor(parsed), channel: 'imap' });
    const markdown = markdownOf(fx, result.itemId);
    expect(markdown.match(new RegExp(mailBlobHref(sha(PNG_BYTES)).replace(/[/.]/g, '\\$&'), 'g'))).toHaveLength(1);
    expect(markdown).toContain('[image: logo.png]');
    expect(markdown).not.toContain('Attachments');
  });

  it('shows a plain (text-only) body as paragraphs that are never read as Markdown', async () => {
    const fx = start();
    const { result } = await fx.take(first({ body: { kind: 'plain', value: '# not a heading\n- not a list\n[a](javascript:alert(1)) **x**' } }));
    const doc = fx.docOf(result.itemId);
    const xml = doc.getXmlFragment('content').toString();
    expect(xml).not.toContain('<bulletList');
    expect(xml).not.toContain('link');
    expect(xml).toContain('# not a heading');
  });
});

describe('mail capture: threads (References and In-Reply-To), one note per thread', () => {
  it('appends a reply as a dated section of the SAME note and puts it back in the inbox', async () => {
    const fx = start();
    const a = await fx.take(first());
    fx.advance(60_000);
    const b = await fx.take(reply('b@example.test'));
    expect(b).toMatchObject({ thread: 'appended', replay: false, result: { itemId: a.result.itemId, outcome: 'created', duplicate: false } });
    expect(fx.count('items')).toBe(1);
    const markdown = markdownOf(fx, a.result.itemId);
    expect(markdown).toContain('Can we meet at ten?');
    expect(markdown).toContain('Reply b@example.test');
    expect(markdown).toContain('Bob');
    expect(markdown.indexOf('Can we meet')).toBeLessThan(markdown.indexOf('Reply b@example.test'));
    expect(itemRow(fx, a.result.itemId)).toMatchObject({ inbox_reason: 'capture', inbox_at: new Date(fx.now()).toISOString() });
    expect(fx.rows('SELECT last_message_id FROM mail_threads')).toEqual([{ last_message_id: 'b@example.test' }]);
    expect(fx.count('mail_messages')).toBe(2);
    expect(fx.count('capture_receipts')).toBe(2);
    expect(fx.count('attachments', 'item_id = ?', a.result.itemId)).toBe(2); // one raw .eml per message
  });

  it('joins a reply that names only In-Reply-To, and one whose References lost the root', async () => {
    const fx = start();
    const a = await fx.take(first());
    const b = await fx.take(reply('b@example.test', { references: [], inReplyTo: 'root@example.test' }));
    const c = await fx.take(reply('c@example.test', { references: ['lost-root@example.test', 'b@example.test'], inReplyTo: 'b@example.test' }));
    expect([b.result.itemId, c.result.itemId]).toEqual([a.result.itemId, a.result.itemId]);
    expect(fx.count('items')).toBe(1);
  });

  it('starts one note per thread: the same subject without shared ids is a different thread', async () => {
    const fx = start();
    const a = await fx.take(first());
    const b = await fx.take(parsedMail({ messageId: 'other@example.test', subject: 'Re: Plan for Friday' }));
    expect(b.result.itemId).not.toBe(a.result.itemId);
    expect(b.thread).toBe('new');
    expect(fx.count('mail_threads')).toBe(2);
  });

  it('a reply that arrives first starts the thread, and the original that arrives later joins it', async () => {
    const fx = start();
    const b = await fx.take(reply('b@example.test'));
    expect(b.thread).toBe('new');
    expect(fx.rows<{ thread_key: string }>('SELECT thread_key FROM mail_threads')[0]!.thread_key).toBe('root@example.test');
    const a = await fx.take(first());
    expect(a).toMatchObject({ thread: 'appended', result: { itemId: b.result.itemId } });
    expect(fx.count('items')).toBe(1);
  });

  it('never appends to a note in the trash: the thread gets a fresh note and the map follows it', async () => {
    const fx = start();
    const a = await fx.take(first());
    fx.items.trash(a.result.itemId, { kind: 'owner' });
    const b = await fx.take(reply('b@example.test'));
    expect(b.thread).toBe('new');
    expect(b.result.itemId).not.toBe(a.result.itemId);
    expect(fx.rows('SELECT item_id FROM mail_threads')).toEqual([{ item_id: b.result.itemId }]);
    expect(markdownOf(fx, a.result.itemId)).not.toContain('Reply b@example.test');
    // The same trashed message arriving again is not "seen again" in the trash: it makes a note too.
    const again = await fx.mail.capture({ parsed: first(), raw: rawFor(first()), channel: 'gmail', sourceId: 'g-9' });
    expect(again.thread).toBe('appended');
    expect(again.result.itemId).toBe(b.result.itemId);
  });
});

describe('mail capture: the Message-ID is the dedupe key and a replay changes nothing', () => {
  it('the same Message-ID by another channel adds no section: the note returns to the inbox as a duplicate', async () => {
    const fx = start();
    const a = await fx.take(first());
    const before = markdownOf(fx, a.result.itemId);
    fx.advance(1000);
    const again = await fx.mail.capture({ parsed: first(), raw: rawFor(first()), channel: 'gmail', sourceId: 'gmail-msg-77', account: 'me@gmail.test' });
    expect(again).toMatchObject({ thread: 'seen-again', replay: false, result: { itemId: a.result.itemId, outcome: 'seen-again', duplicate: false, channel: 'gmail' } });
    expect(markdownOf(fx, a.result.itemId)).toBe(before);
    expect(fx.count('items')).toBe(1);
    expect(fx.count('mail_messages')).toBe(1);
    expect(fx.count('attachments')).toBe(1); // the .eml of the first capture only
    expect(itemRow(fx, a.result.itemId)).toMatchObject({ inbox_reason: 'duplicate', inbox_at: new Date(fx.now()).toISOString() });
    expect(fx.rows('SELECT kind, channel FROM capture_events ORDER BY at, id')).toEqual([{ kind: 'captured', channel: 'mail-forward' }, { kind: 'seen-again', channel: 'gmail' }]);
    expect(fx.outbox().map((entry) => entry.event)).toContain('savesphere.capture-duplicate');
  });

  it('a redelivery (the same channel and source id) answers the FIRST receipt and writes nothing: replay is idempotent', async () => {
    const fx = start();
    const a = await fx.take(first(), { sourceId: 'cf-1' });
    const b = await fx.take(reply('b@example.test'), { sourceId: 'cf-2' });
    const counts = snapshot(fx);
    const firstAnswer = await fx.take(first(), { sourceId: 'cf-1' });
    const secondAnswer = await fx.take(reply('b@example.test'), { sourceId: 'cf-2' });
    expect(firstAnswer).toMatchObject({ replay: true, thread: 'replay', result: { itemId: a.result.itemId, key: a.result.key, outcome: 'created', duplicate: true } });
    expect(secondAnswer).toMatchObject({ replay: true, result: { itemId: b.result.itemId, duplicate: true } });
    expect(snapshot(fx)).toEqual(counts);
  });

  it('the idempotency key is scoped to a credential when asked, like any capture', async () => {
    const fx = start();
    const a = await fx.take(first(), { sourceId: 'same', receiptScope: 'token-a' });
    const other = await fx.take(first(), { sourceId: 'same', receiptScope: 'token-b' });
    expect(other.replay).toBe(false);
    expect(other.thread).toBe('seen-again'); // the Message-ID dedupe still holds across credentials
    expect(other.result.itemId).toBe(a.result.itemId);
  });

  it('a message with no Message-ID gets a stable id from its bytes, so the same bytes are one message', async () => {
    const fx = start();
    const parsed = first({ messageId: null });
    const raw = rawFor(parsed);
    const a = await fx.mail.capture({ parsed, raw, channel: 'imap', sourceId: 'imap-1' });
    const b = await fx.mail.capture({ parsed, raw, channel: 'gmail', sourceId: 'g-1' });
    expect(b.thread).toBe('seen-again');
    expect(b.result.itemId).toBe(a.result.itemId);
    expect(fx.rows<{ message_id: string }>('SELECT message_id FROM mail_messages')[0]!.message_id).toMatch(/^no-id-[0-9a-f]{40}@dude\.invalid$/);
  });

  it('writes nothing at all when the transaction fails part-way (no note, no thread, no receipt), and a retry succeeds', async () => {
    let fail = true;
    const fx = start({ hooks: { beforeCommit: () => { if (fail) throw new Error('boom'); } } });
    const before = snapshot(fx);
    await expect(fx.take(first())).rejects.toThrow('boom');
    expect(snapshot(fx)).toEqual(before);
    fail = false;
    const retry = await fx.take(first());
    expect(retry.thread).toBe('new');
    expect(fx.count('mail_messages')).toBe(1);
  });

  it('refuses a channel that is not a mail channel and an empty message', async () => {
    const fx = start();
    await expect(fx.mail.capture({ parsed: first(), raw: rawFor(first()), channel: 'quick' as never })).rejects.toBeInstanceOf(SaveSphereError);
    await expect(fx.mail.capture({ parsed: first(), raw: new Uint8Array(0), channel: 'gmail' })).rejects.toBeInstanceOf(SaveSphereError);
    expect(fx.count('items')).toBe(0);
  });
});

describe('mail capture: size rules (PD-204) and attachment caps', () => {
  it('records an attachment over the cap and the ones past 50 in the section, and stores the rest', async () => {
    const fx = start();
    const big = new Uint8Array(MAIL_ATTACHMENT_MAX_BYTES + 1);
    const many = Array.from({ length: MAIL_ATTACHMENTS_PER_MESSAGE_MAX + 1 }, (_, i) => {
      const content = new TextEncoder().encode(`file ${i}`);
      return parsedAttachment({ filename: `f${i}.txt`, content, sha256: sha(content) });
    });
    const parsed = first({ attachments: [parsedAttachment({ filename: 'huge.bin', mimeType: 'application/octet-stream', content: big, sha256: sha(big) }), ...many] });
    const { result, skipped } = await fx.take(parsed);
    // huge.bin (too large) and the 52nd file (50 stored from the rest, one over) are skipped.
    expect(skipped).toBe(2);
    expect(fx.count('attachments', 'item_id = ?', result.itemId)).toBe(1 + MAIL_ATTACHMENTS_PER_MESSAGE_MAX); // the .eml and 50 files
    const markdown = markdownOf(fx, result.itemId);
    expect(markdown).toContain('huge.bin');
    expect(markdown).toContain('not saved, too large');
    expect(markdown).toContain('not saved, too many attachments');
    expect(await fx.blobs.has(sha(big))).toBe(false);
  });

  it('stops attaching at the note\'s file limit and says so, without losing the message', async () => {
    const fx = start();
    const a = await fx.take(first());
    const filler = fx.db.prepare("INSERT INTO attachments(id, item_id, blob_sha256, name, media_type, size, role, revision, created_at) VALUES(?, ?, ?, 'f', 'text/plain', 1, 'attachment', 1, '2026-12-08T00:00:00.000Z')");
    const emlSha = fx.rows<{ blob_sha256: string }>('SELECT blob_sha256 FROM attachments WHERE item_id = ?', a.result.itemId)[0]!.blob_sha256;
    for (let i = 0; i < 199; i += 1) filler.run(`filler-${i}`, a.result.itemId, emlSha);
    const b = await fx.take(reply('b@example.test'));
    expect(b.thread).toBe('appended');
    expect(fx.count('attachments', 'item_id = ?', a.result.itemId)).toBe(200);
    expect(markdownOf(fx, a.result.itemId)).toContain('could not be attached');
  });

  it('keeps a body too large for a note as a one-line stub (the raw message is attached), in a new note and in a section', async () => {
    const fx = start();
    const huge = `${'word '.repeat(450_000)}`; // about 2.2 MiB: over the 2 MiB source pre-filter
    const a = await fx.take(first({ body: { kind: 'plain', value: huge } }));
    expect(markdownOf(fx, a.result.itemId)).toContain('too large to show in this note');
    expect(markdownOf(fx, a.result.itemId).length).toBeLessThan(2000);
    expect(fx.count('attachments', 'item_id = ?', a.result.itemId)).toBe(1);
    const b = await fx.take(reply('b@example.test', { body: { kind: 'markdown', value: huge } }));
    expect(b.thread).toBe('appended');
    expect(markdownOf(fx, a.result.itemId).match(/too large to show in this note/g)).toHaveLength(2);
  });

  it('falls back to plain paragraphs when the Markdown build would exceed the note-state rule, and stays a note', async () => {
    const fx = start();
    // Every word its own bold run: about 50 bytes of state each, so ~1.7 MiB of source builds far past 3.5 MiB of state as Markdown, and fits as plain paragraphs.
    const formatted = Array.from({ length: 250_000 }, () => '**ab**').join(' ');
    const a = await fx.take(first({ body: { kind: 'markdown', value: formatted } }));
    const state = fx.docs.getState(a.result.itemId).state;
    expect(state.byteLength).toBeLessThanOrEqual(3.5 * 1024 * 1024);
    const markdown = markdownOf(fx, a.result.itemId);
    expect(markdown).toContain('ab');
    expect(markdown).not.toContain('too large to show'); // plain paragraphs fit, so it is not the stub
    expect(fx.docOf(a.result.itemId).getXmlFragment('content').toString()).not.toContain('<strong');
  }, 120_000);

  it('notes that HTML it could not convert was replaced by the text version', async () => {
    const fx = start();
    const { result } = await fx.take(first({ htmlState: 'skipped', body: { kind: 'plain', value: 'the text version' } }));
    expect(markdownOf(fx, result.itemId)).toContain('too complex to convert');
  });
});

describe('mail capture through the worker pool (a real child process)', () => {
  let bundle = '';
  const pools: WorkerPool[] = [];
  beforeAll(async () => { bundle = await buildTestExtractionBundle(); }, 120_000);
  afterAll(async () => { for (const pool of pools) await pool.shutdown(); });

  async function startRaw(): Promise<MailFixture> {
    const base = mkdtempSync(path.join(os.tmpdir(), 'ss-mailcap-'));
    const pool = createWorkerPool({ scratchRoot: path.join(base, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size: 2 });
    await pool.start();
    pools.push(pool);
    return start({ parse: createMailParser({ workers: pool, workDir: path.join(base, 'work') }) });
  }

  it('parses a real multipart message with an attachment and a cid image, builds the thread note, and a reply joins it', async () => {
    const fx = await startRaw();
    const pdf = new TextEncoder().encode('%PDF-1.4 real attachment');
    const raw = multipartMessage({
      text: 'plain', html: '<h2>Agenda</h2><p>See <img src="cid:Logo-1@x.test" width="40"> and <a href="https://ok.example/doc">the doc</a>.</p><script>alert(1)</script>',
      files: [{ name: 'agenda.pdf', type: 'application/pdf', bytes: pdf }], inline: [{ cid: 'Logo-1@x.test', name: 'logo.png', type: 'image/png', bytes: PNG_BYTES }],
      fields: { subject: 'Agenda', messageId: '<m1@x.test>' },
    });
    const a = await fx.mail.captureRaw(raw, { channel: 'mail-forward', account: 'save@dude.example.test' });
    expect(a.ok && a.thread).toBe('new');
    if (!a.ok) return;
    const markdown = markdownOf(fx, a.result.itemId);
    expect(markdown).toContain('Agenda');
    expect(markdown).toContain(`[image: logo.png](${mailBlobHref(sha(PNG_BYTES))})`);
    expect(markdown).toContain('[the doc](https://ok.example/doc)');
    expect(markdown).toContain(`[agenda.pdf](${mailBlobHref(sha(pdf))})`);
    expect(markdown).not.toContain('alert(1)');
    expect(fx.count('attachments', 'item_id = ?', a.result.itemId)).toBe(3); // the .eml, the PDF and the image
    expect(await fx.blobs.has(sha(raw))).toBe(true);

    const replyRaw = textMessage('Thanks!', { subject: 'Re: Agenda', messageId: '<m2@x.test>', inReplyTo: '<m1@x.test>', references: '<m1@x.test>', from: 'Bob <bob@x.test>' });
    const b = await fx.mail.captureRaw(replyRaw, { channel: 'mail-forward' });
    expect(b.ok && b.thread).toBe('appended');
    expect(b.ok && b.result.itemId).toBe(a.result.itemId);
    expect(markdownOf(fx, a.result.itemId)).toContain('Thanks!');

    // The same raw message again, by another channel and by redelivery.
    const again = await fx.mail.captureRaw(raw, { channel: 'imap', sourceId: 'imap-uid-5' });
    expect(again.ok && again.thread).toBe('seen-again');
    const counts = snapshot(fx);
    const redelivered = await fx.mail.captureRaw(raw, { channel: 'mail-forward' });
    expect(redelivered.ok && redelivered.replay).toBe(true);
    expect(snapshot(fx)).toEqual(counts);
  }, 120_000);

  it('drops an unparseable message with an audit row and no note, and never marks it retryable', async () => {
    const fx = await startRaw();
    const before = snapshot(fx);
    const outcome = await fx.mail.captureRaw(nestedBomb(300), { channel: 'mail-forward' });
    expect(outcome).toEqual({ ok: false, reason: 'unparseable', retryable: false });
    expect({ ...snapshot(fx), audit_outbox: 0 }).toEqual({ ...before, audit_outbox: 0 });
    const refused = fx.outbox().filter((entry) => entry.event === 'savesphere.capture-refused');
    expect(refused).toHaveLength(1);
    expect(JSON.parse(refused[0]!.payload_json)).toMatchObject({ channel: 'mail-forward', reason: 'unparseable' });
    expect(fx.count('items')).toBe(0);
  }, 60_000);

  it('answers an oversize message before any worker starts and audits the drop', async () => {
    const fx = await startRaw();
    const outcome = await fx.mail.captureRaw(new Uint8Array(25 * 1024 * 1024 + 1), { channel: 'gmail' });
    expect(outcome).toEqual({ ok: false, reason: 'too-large', retryable: false });
    expect(fx.outbox().filter((entry) => entry.event === 'savesphere.capture-refused')).toHaveLength(1);
  });

  it('is unavailable without a parser', async () => {
    const fx = start();
    await expect(fx.mail.captureRaw(textMessage('x'), { channel: 'imap' })).rejects.toBeInstanceOf(SaveSphereError);
  });
});
