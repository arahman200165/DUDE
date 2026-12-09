import { afterEach, describe, expect, it } from 'vitest';
import { openCaptureFixture } from '../savesphere/capture/capture-fixture.js';
import { createMailCaptureService } from '../savesphere/mail/mail-capture-service.js';
import { FakeGraph } from '../savesphere/mail/graph/fake-graph.js';
import { createGraphConnector } from '../savesphere/mail/graph/graph-connector.js';
import { MICROSOFT_GRAPH_ENDPOINTS } from '../savesphere/mail/graph/graph-oauth.js';
import { hubLoggerOptions } from './logger.js';
import { startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';
import { MAIL_CHANNELS, OWNER, SENDER, inboxOf, mailState, markdownOf, msg, onlyItemId, openMailChannels, rawOf, reply, stubParser, triage } from '../savesphere/mail/mail-suite-kit.js';
import type { ChannelDriver, MailChannelName, MailChannels } from '../savesphere/mail/mail-suite-kit.js';
import type { MailParser } from '../savesphere/mail/mail-parser.js';

/**
 * The mail redelivery suite (32-SS3, Milestone 911, PD-185, PD-192, PD-201): EVERY mail channel (the `save@` ingest service, Gmail, Microsoft Graph mail, IMAP, and Teams in its own describe) proves that
 * delivery is at-least-once and the result is exactly-once. Each scenario runs against the final database state, not the connector's own counters: items, sections (level-2 headings), attachments (the raw
 * `.eml`), mail and thread rows, `capture_events` (`captured` and `seen-again`), receipts and blob references. The channels sit on ONE database behind ONE mail capture service, so the same Message-ID
 * arriving by two channels meets in the same tables. The fakes are the existing `fake-google.ts`, `fake-graph.ts` and `fake-imap-server.ts`; the parser is the deterministic stub (the real worker
 * parser is exercised by the security suite and `mail-parser.spec.ts`). The ingest ROUTE (HTTP, headers, 503 for a transient failure) has its own describe at the end.
 */
const open: MailChannels[] = [];
async function channels(options: Parameters<typeof openMailChannels>[0] = {}): Promise<MailChannels> {
  const c = await openMailChannels(options);
  open.push(c);
  return c;
}
afterEach(async () => { while (open.length > 0) await open.pop()!.close(); });

const TIMEOUT = 60_000;

describe.each(MAIL_CHANNELS)('mail redelivery: %s', (name: MailChannelName) => {
  const driverOf = (c: MailChannels): ChannelDriver => c.drivers[name];

  it('the same message delivered twice is one note, one section and one raw attachment; a copy from a connector is exactly one seen-again event', async () => {
    const c = await channels();
    const d = driverOf(c);
    const m = msg();
    await d.deliver(rawOf(m));
    const first = mailState(c.fx);
    expect(first).toMatchObject({ items: 1, sections: 1, attachments: 1, messages: 1, threads: 1, captured: 1, seenAgain: 0, receipts: 1 });
    await d.deliver(rawOf(m));
    // Ingest: the same Message-ID is the same key, so the second post is a replay that writes nothing. Connectors: a second copy is a second source, so exactly one seen-again row and one more receipt.
    expect(mailState(c.fx)).toEqual({ ...first, seenAgain: d.copyIsNewSource ? 1 : 0, receipts: d.copyIsNewSource ? 2 : 1 });
    expect(markdownOf(c.fx, onlyItemId(c.fx))).toContain(m.body);
    // Everything held nothing but ONE original of the message.
    expect(c.fx.count('attachments', "name LIKE '%.eml'")).toBe(1);
  }, TIMEOUT);

  it('a crash between the staged blobs and the transaction stores nothing, and the redelivery then captures exactly once', async () => {
    const c = await channels();
    const d = driverOf(c);
    const m = msg();
    c.crash.next = true;
    await d.deliver(rawOf(m));
    expect(mailState(c.fx)).toEqual({ items: 0, sections: 0, attachments: 0, messages: 0, threads: 0, captured: 0, seenAgain: 0, receipts: 0, blobRefs: 0 });
    // The connector's or the Worker's retry: the channel offers the same message again.
    await d.poll();
    if (name === 'ingest') await d.deliver(rawOf(m));
    expect(mailState(c.fx)).toMatchObject({ items: 1, sections: 1, attachments: 1, messages: 1, captured: 1, seenAgain: 0, receipts: 1 });
  }, TIMEOUT);

  it('a crash between the capture and the cursor advance replays on the next run without a duplicate, a new section or a new event', async () => {
    const c = await channels();
    const d = driverOf(c);
    const root = msg();
    await d.deliver(rawOf(root));
    await d.deliver(rawOf(reply(root)), { replyToTracked: true });
    const before = mailState(c.fx);
    expect(before).toMatchObject({ items: 1, sections: 2, messages: 2, attachments: 2, captured: 2 });
    triage(c.fx);
    await d.rewind();
    expect(mailState(c.fx)).toEqual(before);
    // The replay did not touch the inbox: the receipts answered before anything was written.
    expect(inboxOf(c.fx, onlyItemId(c.fx))).toEqual({ inbox_at: null, inbox_reason: null });
  }, TIMEOUT);

  it('a provider cursor reset (history 404, delta 410, UIDVALIDITY change; the sender retry queue for ingest) re-reads without duplicating anything', async () => {
    const c = await channels();
    const d = driverOf(c);
    const a = msg();
    const b = msg({ subject: 'Another thread' });
    await d.deliver(rawOf(a));
    await d.deliver(rawOf(b));
    const before = mailState(c.fx);
    expect(before).toMatchObject({ items: 2, sections: 2, captured: 2 });
    await d.reset();
    // An IMAP UIDVALIDITY change renumbers every message, so the re-scan meets each one as a NEW source (the receipt names the UIDVALIDITY and UID): the Message-ID makes it a `seen-again` event
    // for each, never a second note, section or attachment. Every other channel's reset is answered by the receipts alone.
    const renumbered = name === 'imap' ? 2 : 0;
    expect(mailState(c.fx)).toEqual({ ...before, seenAgain: before.seenAgain + renumbered, receipts: before.receipts + renumbered });
    // A new message after the reset is still captured (the reset did not strand the channel).
    await d.deliver(rawOf(msg({ subject: 'After the reset' })));
    expect(mailState(c.fx)).toMatchObject({ items: 3, captured: 3 });
  }, TIMEOUT);

  it('a reply adds a section to the ONE note and puts it back in the inbox; a replayed reply adds nothing and a copy of it only reports seen-again', async () => {
    const c = await channels();
    const d = driverOf(c);
    const root = msg();
    await d.deliver(rawOf(root));
    const id = onlyItemId(c.fx);
    triage(c.fx);
    const r = reply(root);
    await d.deliver(rawOf(r), { replyToTracked: true });
    expect(mailState(c.fx)).toMatchObject({ items: 1, sections: 2, messages: 2, attachments: 2, captured: 2, seenAgain: 0 });
    expect(inboxOf(c.fx, id).inbox_reason).toBe('capture');
    expect(inboxOf(c.fx, id).inbox_at).not.toBeNull();
    expect(markdownOf(c.fx, id)).toContain(r.body);
    const afterReply = mailState(c.fx);

    triage(c.fx);
    await d.deliver(rawOf(r), { replyToTracked: true });
    expect(mailState(c.fx)).toEqual({ ...afterReply, seenAgain: d.copyIsNewSource ? 1 : 0, receipts: afterReply.receipts + (d.copyIsNewSource ? 1 : 0) });
    // A connector's copy is reported "seen again" and surfaces the note once more; a plain replay (ingest) changes nothing.
    expect(inboxOf(c.fx, id).inbox_reason).toBe(d.copyIsNewSource ? 'duplicate' : null);
  }, TIMEOUT);
});

describe('mail redelivery: one Message-ID through two different channels', () => {
  it('is seen again, never a second note, in every order of the four channels, with one seen-again event per extra channel', async () => {
    const c = await channels();
    const m = msg();
    const order: MailChannelName[] = ['ingest', 'gmail', 'graph-mail', 'imap'];
    for (const name of order) await c.drivers[name].deliver(rawOf(m));
    expect(mailState(c.fx)).toMatchObject({ items: 1, sections: 1, attachments: 1, messages: 1, threads: 1, captured: 1, seenAgain: 3, receipts: 4 });
    expect(c.fx.rows<{ channel: string }>("SELECT channel FROM capture_events WHERE kind = 'seen-again' ORDER BY channel").map((r) => r.channel)).toEqual(['gmail', 'graph-mail', 'imap']);
    expect(c.fx.rows<{ channel: string }>("SELECT channel FROM capture_events WHERE kind = 'captured'").map((r) => r.channel)).toEqual(['mail-forward']);
    // Replaying every channel afterwards changes nothing at all.
    const settled = mailState(c.fx);
    for (const name of order) await c.drivers[name].rewind();
    for (const name of order) await c.drivers[name].reset();
    // The one exception is IMAP's UIDVALIDITY change: its re-scan meets the message under a new UID, one more `seen-again` event and no other change.
    expect(mailState(c.fx)).toEqual({ ...settled, seenAgain: settled.seenAgain + 1, receipts: settled.receipts + 1 });
  }, TIMEOUT);

  it('works in the reverse order too (IMAP first, the save@ copy last) and a reply that arrives by another channel joins the one thread note', async () => {
    const c = await channels();
    const root = msg();
    await c.drivers.imap.deliver(rawOf(root));
    await c.drivers.ingest.deliver(rawOf(root));
    expect(mailState(c.fx)).toMatchObject({ items: 1, captured: 1, seenAgain: 1 });
    expect(c.fx.rows<{ channel: string }>("SELECT channel FROM capture_events WHERE kind = 'seen-again'").map((r) => r.channel)).toEqual(['mail-forward']);
    const r = reply(root);
    await c.drivers['graph-mail'].deliver(rawOf(r));
    await c.drivers.gmail.deliver(rawOf(r));
    expect(mailState(c.fx)).toMatchObject({ items: 1, sections: 2, messages: 2, attachments: 2, threads: 1, captured: 2, seenAgain: 2 });
  }, TIMEOUT);
});

describe('mail redelivery: Teams self-chat (Microsoft Graph, work account)', () => {
  const fixtures: Array<{ fx: ReturnType<typeof openCaptureFixture> }> = [];
  afterEach(() => { while (fixtures.length > 0) fixtures.pop()!.fx.close(); });

  async function teams(options: { crash?: { next: boolean } } = {}) {
    const crash = options.crash ?? { next: false };
    const fx = openCaptureFixture({ hooks: { beforeCommit: () => { if (crash.next) { crash.next = false; throw new Error('simulated crash before commit'); } } } });
    fixtures.push({ fx });
    let n = 0;
    const mail = createMailCaptureService(fx.ctx, { items: fx.items, attachments: fx.attachments, docs: fx.docs, blobs: fx.blobs, makeBlockId: () => `tblk${(++n).toString(36).padStart(5, '0')}`, parse: stubParser });
    const graph = new FakeGraph();
    graph.email = 'owner@example.test';
    graph.tenantId = '11111111-2222-3333-4444-555555555555';
    const tokens = new Map<string, string>();
    const connector = createGraphConnector(fx.ctx, {
      mail, capture: fx.capture, origin: () => 'https://hub.example.test', secrets: { getToken: (id) => tokens.get(id) ?? null, putToken: (id, t) => { tokens.set(id, t); }, deleteToken: (id) => tokens.delete(id) },
      fetch: graph.fetch, endpoints: MICROSOFT_GRAPH_ENDPOINTS, markSecretExpected: () => undefined, sleep: () => Promise.resolve(), random: () => 0,
    });
    const started = connector.startConsent({ clientId: '22222222-3333-4444-5555-666666666666', authority: 'organizations', acknowledgedEmployerPolicy: true, folderId: 'AAMk-receipts', teams: true, includeExisting: true }, OWNER);
    expect((await connector.authorizations.handleCallback({ state: new URL(started.authorizationUrl).searchParams.get('state')!, code: 'code-ok', error: undefined })).result).toBe('authorized');
    const id = connector.consentStatus(started.pendingId).connectionId!;
    return { fx, graph, connector, crash, id, poll: () => connector.pollNow(id, OWNER) };
  }
  const state = (fx: ReturnType<typeof openCaptureFixture>) => ({
    items: fx.count('items'), captured: fx.count('capture_events', "kind = 'captured' AND channel = 'teams'"), seenAgain: fx.count('capture_events', "kind = 'seen-again'"), receipts: fx.count('capture_receipts'), blobRefs: fx.count('blob_refs'),
  });

  it('delivering the same chat message again (a re-poll, an edit, a copy of the high-water mark) is one note per message', async () => {
    const t = await teams();
    t.graph.addChatMessage('remember the milk', { id: 'chat-1' });
    t.graph.addChatMessage('call the bank', { id: 'chat-2' });
    await t.poll();
    expect(state(t.fx)).toMatchObject({ items: 2, captured: 2, seenAgain: 0, receipts: 2 });
    await t.poll();
    t.graph.editChatMessage('chat-1', 'remember the oat milk');
    await t.poll();
    expect(state(t.fx)).toMatchObject({ items: 2, captured: 2, seenAgain: 0, receipts: 2 });
  }, TIMEOUT);

  it('a crash before the commit stores nothing and the next poll captures the message once; a crash after the capture replays from the rewound mark and from a reset chat', async () => {
    const t = await teams();
    t.graph.addChatMessage('first thought', { id: 'chat-1' });
    t.crash.next = true;
    await t.poll();
    expect(state(t.fx)).toEqual({ items: 0, captured: 0, seenAgain: 0, receipts: 0, blobRefs: 0 });
    await t.poll();
    expect(state(t.fx)).toMatchObject({ items: 1, captured: 1, receipts: 1 });
    const settled = state(t.fx);
    t.fx.db.prepare('UPDATE mail_graph_connections SET teams_hw = NULL WHERE id = ?').run(t.id);
    await t.poll();
    expect(state(t.fx)).toEqual(settled);
    t.fx.db.prepare('UPDATE mail_graph_connections SET teams_hw = NULL, teams_chat_id = NULL WHERE id = ?').run(t.id);
    await t.poll();
    expect(state(t.fx)).toEqual(settled);
    t.graph.addChatMessage('after the reset', { id: 'chat-2' });
    await t.poll();
    expect(state(t.fx)).toMatchObject({ items: 2, captured: 2 });
  }, TIMEOUT);

  it('a Teams note never turns into a second note of a mail thread, and the mail tables stay empty', async () => {
    const t = await teams();
    t.graph.addChatMessage('Re: Plan for the week', { id: 'chat-1' });
    await t.poll();
    expect(t.fx.count('mail_messages')).toBe(0);
    expect(t.fx.count('mail_threads')).toBe(0);
  }, TIMEOUT);
});

describe('mail redelivery: POST /api/v1/ingest/mail (the real route)', () => {
  const logLines: string[] = [];
  let hub: UploadHub;
  let mode: 'normal' | 'crash' = 'normal';
  const parse: MailParser = async (raw, options) => (mode === 'crash' ? { ok: false, reason: 'crashed', retryable: true } : stubParser(raw, options));
  const GENEROUS = { perMinute: 6_000_000, burst: 1_000_000 };
  const count = (sql: string): number => (hub.sdb.db.prepare(sql).get() as { n: number }).n;
  let token = '';

  async function start(): Promise<void> {
    hub = await startUploadHub({
      saveSphere: true, mail: { parse }, rateLimit: { flood: GENEROUS, read: GENEROUS, ingestToken: GENEROUS, ingestMail: { perMinute: 6_000, burst: 1_000 }, ingestFailure: GENEROUS },
      logger: hubLoggerOptions({ write: (chunk: string) => { logLines.push(chunk); } }, { DUDE_HUB_LOG_LEVEL: 'trace' }),
    });
    const minted = await hub.call('POST', '/admin/ingest-tokens', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { label: 'redelivery', scopes: ['ingest:mail'] } });
    token = minted.json.secret as string;
    const put = await hub.call('PUT', '/savesphere/settings/mail-allowlist', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { entries: [SENDER] } });
    expect(put.status, put.raw.body).toBe(200);
  }
  afterEach(async () => { mode = 'normal'; await hub?.close(); });

  const post = async (raw: Uint8Array): Promise<{ status: number; retryAfter: unknown; json: any }> => {
    const res = await hub.hub.app.inject({
      method: 'POST', url: '/api/v1/ingest/mail', payload: Buffer.from(raw),
      headers: { host: `127.0.0.1:${hub.hub.port}`, 'content-type': 'message/rfc822', authorization: `Bearer ${token}`, 'x-dude-raw-size': String(raw.byteLength), 'x-dude-cf-auth': 'dmarc=pass' },
    });
    let json: unknown = null;
    try { json = JSON.parse(res.body); } catch { /* not JSON */ }
    return { status: res.statusCode, retryAfter: res.headers['retry-after'], json };
  };

  it('answers 201 then 200 duplicate for the same message, 503 with Retry-After while the parser is down (nothing stored, nothing counted) and succeeds once on the retry', async () => {
    await start();
    const m = msg();
    mode = 'crash';
    const down = await post(rawOf(m));
    expect([down.status, down.retryAfter]).toEqual([503, '30']);
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(0);
    mode = 'normal';
    const first = await post(rawOf(m));
    expect([first.status, first.json.result, first.json.duplicate]).toEqual([201, 'accepted', false]);
    // Cloudflare retried after a lost answer, twice more, and the same message arrived under a rotated token's header too.
    for (let i = 0; i < 2; i += 1) {
      const again = await post(rawOf(m));
      expect([again.status, again.json.result, again.json.duplicate]).toEqual([200, 'accepted', true]);
    }
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM mail_messages')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM attachments')).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM capture_events WHERE kind = 'seen-again'")).toBe(0);
    const reply1 = reply(m);
    expect((await post(rawOf(reply1))).status).toBe(201);
    expect((await post(rawOf(reply1))).json.duplicate).toBe(true);
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM mail_messages')).toBe(2);
  }, TIMEOUT);

  it('triaged mail stays triaged when Cloudflare redelivers: a replay never bumps the inbox', async () => {
    await start();
    const m = msg();
    expect((await post(rawOf(m))).status).toBe(201);
    hub.sdb.db.prepare('UPDATE items SET inbox_at = NULL, inbox_reason = NULL').run();
    expect((await post(rawOf(m))).status).toBe(200);
    expect(count('SELECT COUNT(*) AS n FROM items WHERE inbox_at IS NOT NULL')).toBe(0);
  }, TIMEOUT);
});
