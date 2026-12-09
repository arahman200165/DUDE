import { afterEach, describe, expect, it } from 'vitest';
import { openCaptureFixture } from '../../capture/capture-fixture.js';
import type { CaptureFixture } from '../../capture/capture-fixture.js';
import { createMailCaptureService } from '../mail-capture-service.js';
import type { MailParser } from '../mail-parser.js';
import { parsedMail } from '../mail-fixtures.js';
import { FakeImapServer } from './fake-imap-server.js';
import type { FakeImapOptions } from './fake-imap-server.js';
import { openImapSession } from './imap-client.js';
import { IMAP_RESCAN_MAX, ImapRefusal, createImapConnector } from './imap-connector.js';
import type { ImapConnector, ImapSecrets } from './imap-connector.js';

const OWNER = { kind: 'owner' as const, id: 'owner-1' };
const SUBJECT = 'Quarterly numbers SUBJECT-MARKER';

const rawOf = (messageId: string, body: string, options: { inReplyTo?: string; subject?: string } = {}): string =>
  `Message-ID: <${messageId}>\r\nSubject: ${options.subject ?? SUBJECT}\r\n${options.inReplyTo === undefined ? '' : `In-Reply-To: <${options.inReplyTo}>\r\nReferences: <${options.inReplyTo}>\r\n`}\r\n${body}\r\n`;

/** The mail parser worker stands in as a function that reads the few headers the raw messages carry (the worker has its own specs). A subject with `REFUSE` is refused for good, one with `CRASH` is a transient worker failure. */
const stubParser: MailParser = async (raw) => {
  const text = new TextDecoder().decode(raw);
  const [head = '', ...rest] = text.split('\r\n\r\n');
  const header = (name: string): string | null => new RegExp(`^${name}: <?([^>\\r\\n]*)>?`, 'mi').exec(head)?.[1] ?? null;
  const subject = header('Subject') ?? '';
  if (subject.includes('REFUSE')) return { ok: false, reason: 'unparseable', retryable: false } as never;
  if (subject.includes('CRASH')) return { ok: false, reason: 'crashed', retryable: true } as never;
  const parent = header('In-Reply-To');
  const body = rest.join('\r\n\r\n').trim();
  return { ok: true, mail: parsedMail({ messageId: header('Message-ID'), subject, inReplyTo: parent, references: parent === null ? [] : [parent], text: body, body: { kind: 'plain', value: body } }) };
};

class MemorySecrets implements ImapSecrets {
  readonly passwords = new Map<string, string>();
  unreadable = false;
  getPassword(id: string): string | null { if (this.unreadable) throw new Error('unreadable'); return this.passwords.get(id) ?? null; }
  putPassword(id: string, password: string): void { this.passwords.set(id, password); }
  deletePassword(id: string): boolean { return this.passwords.delete(id); }
}

const open: CaptureFixture[] = [];
const servers: FakeImapServer[] = [];
afterEach(async () => {
  while (open.length > 0) open.pop()!.close();
  while (servers.length > 0) await servers.pop()!.stop();
});

interface StartOptions extends Partial<FakeImapOptions> {
  /** Trust the stub's certificate (default); false leaves verification to the system roots, which do not know it. */
  trust?: boolean;
  caps?: { messages?: number; calls?: number };
  timeoutMs?: number;
  resolveAll?: (host: string) => Promise<Array<{ address: string; family: number }>>;
}

async function start(options: StartOptions = {}) {
  const fx = openCaptureFixture();
  open.push(fx);
  const server = new FakeImapServer({ mode: options.mode ?? 'tls', ...(options.names === undefined ? {} : { names: options.names }), ...(options.offerStartTls === undefined ? {} : { offerStartTls: options.offerStartTls }) });
  servers.push(server);
  await server.start();
  let counter = 0;
  const mail = createMailCaptureService(fx.ctx, {
    items: fx.items, attachments: fx.attachments, docs: fx.docs, blobs: fx.blobs, makeBlockId: () => `iblk${(++counter).toString(36).padStart(5, '0')}`, parse: stubParser,
  });
  const secrets = new MemorySecrets();
  const expected: boolean[] = [];
  const timeoutMs = options.timeoutMs ?? 4000;
  const connector: ImapConnector = createImapConnector(fx.ctx, {
    mail, secrets, markSecretExpected: (e) => expected.push(e), timeouts: { connect: timeoutMs, greeting: timeoutMs, socket: timeoutMs },
    ...(options.trust === false ? {} : { ca: server.certPem }), ...(options.caps === undefined ? {} : { caps: options.caps }),
    ...(options.resolveAll === undefined ? {} : { resolveAll: options.resolveAll as never }),
  });
  const rig = {
    fx, server, secrets, connector, expected,
    request(extra: Record<string, unknown> = {}) {
      return { host: '127.0.0.1', port: server.port, security: options.mode === 'starttls' ? 'starttls' as const : 'tls' as const, username: server.user, password: server.password, ...extra } as Parameters<ImapConnector['create']>[0];
    },
    create: (extra: Record<string, unknown> = {}) => connector.create(rig.request(extra), OWNER),
    poll: (id: string) => connector.pollNow(id, OWNER),
    notes: () => fx.count('items'),
    receipts: () => fx.count('capture_receipts'),
    row: (id: string) => fx.db.prepare('SELECT * FROM mail_imap_connections WHERE id = ?').get(id) as Record<string, unknown>,
    view: () => connector.list().connections[0]!,
    changes: () => fx.outbox().filter((e) => e.event === 'savesphere.mail-connection-changed').map((e) => JSON.parse(e.payload_json) as Record<string, unknown>),
    polled: () => fx.outbox().filter((e) => e.event === 'savesphere.mail-connector-polled').map((e) => JSON.parse(e.payload_json) as Record<string, unknown>),
    everything: () => JSON.stringify([fx.outbox(), connector.list()]),
    bodyFetches: () => server.lines.filter((l) => /^UID FETCH .*BODY/.test(l)),
  };
  return rig;
}

let mailCounter = 0;
const addMail = (server: FakeImapServer, body: string, extra: { inReplyTo?: string; messageId?: string; subject?: string; folder?: string } = {}): number => {
  mailCounter += 1;
  return server.add(rawOf(extra.messageId ?? `msg${mailCounter}@mail.example.test`, body, { ...(extra.inReplyTo === undefined ? {} : { inReplyTo: extra.inReplyTo }), ...(extra.subject === undefined ? {} : { subject: extra.subject }) }), extra.folder);
};

describe('imap connector: creating a connection', () => {
  it('tests the login and folder first, stores the password only in the secret store, masks the user name and audits the address class', async () => {
    const rig = await start();
    const view = await rig.create();
    expect(view).toMatchObject({ provider: 'imap', host: '127.0.0.1', security: 'tls', usernameHint: 'o***@example.test', folder: 'INBOX', allowSelfSigned: false, enabled: true, state: 'never-polled', lastError: null });
    expect(rig.secrets.passwords.get(view.id)).toBe(rig.server.password);
    expect(rig.expected).toEqual([true]);
    expect(rig.server.commands).toContain('EXAMINE');
    expect(rig.server.commands.indexOf('EXAMINE')).toBeGreaterThan(rig.server.commands.findIndex((c) => c === 'LOGIN' || c === 'AUTHENTICATE'));
    expect(rig.changes()).toEqual([expect.objectContaining({ provider: 'imap', connection: view.id, change: 'linked', relinked: false, hostClass: 'private', security: 'tls', selfSigned: false })]);
    expect(JSON.stringify(rig.row(view.id))).not.toContain(rig.server.password);
  });

  it('refuses a wrong password, a missing folder, an unverified certificate and an unreachable port with closed reasons, and stores nothing', async () => {
    const rig = await start();
    const failures: Array<[Record<string, unknown>, string]> = [
      [{ password: 'wrong password' }, 'imap-auth-failed'],
      [{ folder: 'No such folder' }, 'imap-folder-not-found'],
    ];
    for (const [extra, reason] of failures) {
      const error = await rig.create(extra).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ImapRefusal);
      expect((error as ImapRefusal).reason).toBe(reason);
      expect((error as ImapRefusal).status).toBe(400);
      expect((error as ImapRefusal).message).not.toContain('wrong password');
    }
    const dead = new FakeImapServer({ mode: 'tls' });
    await dead.start();
    const closedPort = dead.port;
    await dead.stop();
    await expect(rig.create({ port: closedPort })).rejects.toMatchObject({ reason: 'imap-host-unreachable' });
    expect(rig.secrets.passwords.size).toBe(0);
    expect(rig.connector.list().connections).toEqual([]);
    expect(rig.expected).toEqual([]);

    const untrusted = await start({ trust: false });
    await expect(untrusted.create()).rejects.toMatchObject({ reason: 'imap-tls-failed' });
    expect(untrusted.server.commands.filter((c) => c === 'LOGIN' || c === 'AUTHENTICATE')).toEqual([]); // the password never left the Hub over an unverified channel
    expect(untrusted.secrets.passwords.size).toBe(0);
  });

  it('verifies certificate verification: the name must match, and allowSelfSigned is the one audited switch', async () => {
    const lookup = async (host: string) => (host === 'imap.test' || host === 'other.test' ? [{ address: '127.0.0.1', family: 4 }] : Promise.reject(new Error('ENOTFOUND')));
    const rig = await start({ names: ['imap.test'], resolveAll: lookup });
    const ok = await rig.create({ host: 'imap.test' });
    expect(ok.host).toBe('imap.test');
    await expect(rig.create({ host: 'other.test' })).rejects.toMatchObject({ reason: 'imap-tls-failed' }); // trusted certificate, wrong name
    await expect(rig.create({ host: 'nowhere.test' })).rejects.toMatchObject({ reason: 'imap-host-unreachable' });

    const selfSigned = await start({ trust: false });
    const view = await selfSigned.create({ allowSelfSigned: true });
    expect(view.allowSelfSigned).toBe(true);
    expect(selfSigned.changes()).toEqual([expect.objectContaining({ change: 'linked', selfSigned: true })]);
  });

  it('never connects to a link-local, metadata or mixed answer, whatever the name resolves to', async () => {
    const resolve = async (host: string) => {
      if (host === 'meta.test') return [{ address: '169.254.169.254', family: 4 }];
      if (host === 'mixed.test') return [{ address: '127.0.0.1', family: 4 }, { address: '169.254.169.254', family: 4 }];
      return [{ address: '100.100.100.200', family: 4 }];
    };
    const rig = await start({ resolveAll: resolve });
    for (const host of ['meta.test', 'mixed.test', 'alibaba.test', '169.254.169.254', '[fe80::1]', '0.0.0.0']) {
      await expect(rig.create({ host: host.replace(/^\[|\]$/g, '') }), host).rejects.toMatchObject({ reason: 'imap-host-unreachable' });
    }
    expect(rig.server.connections).toBe(0);
    expect(rig.secrets.passwords.size).toBe(0);
  });

  it('refuses a host that is not a name or an address, an empty field and a sixth connection; the same account again is one connection', async () => {
    const rig = await start();
    for (const host of ['imap.example.com/inbox', 'user@host', 'a b', '-bad.example', 'exa mple.com']) await expect(rig.create({ host }), host).rejects.toMatchObject({ status: 400, reason: 'invalid' });
    const first = await rig.create();
    const again = await rig.create({ password: rig.server.password });
    expect(again.id).toBe(first.id);
    expect(rig.connector.list().connections).toHaveLength(1);
    expect(rig.changes().map((c) => c['relinked'])).toEqual([false, true]);
    for (let i = 2; i <= 5; i += 1) await rig.create({ username: `${rig.server.user}`, host: `127.0.0.${i}` }).catch(() => undefined);
    // Fill the table directly: the limit counts rows, whatever their hosts.
    for (let i = 0; i < 4; i += 1) {
      rig.fx.db.prepare("INSERT OR IGNORE INTO mail_imap_connections(id, account_hash, host, port, security, username, username_hint, folder, linked_at, updated_at) VALUES(?, ?, 'h', 993, 'tls', 'u', 'u***', 'INBOX', 't', 't')").run(`fill${i}`, `${i}`.repeat(64));
    }
    expect(rig.connector.list().connections.length).toBe(5);
    await expect(rig.create({ username: 'someone.else@example.test' })).rejects.toMatchObject({ status: 409, reason: 'limit-exceeded' });
  });

  it('works over STARTTLS, and a server that does not offer it is tls-failed before any login is sent', async () => {
    const rig = await start({ mode: 'starttls' });
    const view = await rig.create();
    expect(view.security).toBe('starttls');
    expect(rig.server.commands).toContain('STARTTLS');
    expect(rig.server.commands.indexOf('STARTTLS')).toBeLessThan(rig.server.commands.findIndex((c) => c === 'LOGIN' || c === 'AUTHENTICATE'));

    const plain = await start({ mode: 'starttls', offerStartTls: false });
    await expect(plain.create()).rejects.toMatchObject({ reason: 'imap-tls-failed' });
    expect(plain.server.commands.filter((c) => c === 'LOGIN' || c === 'AUTHENTICATE')).toEqual([]);
    expect(plain.secrets.passwords.size).toBe(0);
  });
});

describe('imap connector: the poll', () => {
  it('first sync of a chosen folder captures what is there, in ascending order, as raw mail of channel imap with a per-message source id; the next poll is incremental', async () => {
    const rig = await start();
    const bodies = ['one', 'two', 'three'];
    for (const body of bodies) addMail(rig.server, body);
    const { id } = await rig.create({ includeExisting: true });
    const first = await rig.poll(id);
    expect(first).toMatchObject({ outcome: 'ok', counts: { mode: 'initial', captured: 3, duplicates: 0, skipped: 0 } });
    expect(rig.notes()).toBe(3);
    expect(rig.row(id)).toMatchObject({ last_uid: 3, walk: 'incremental', uidvalidity: rig.server.folder().uidValidity });
    const order = rig.bodyFetches().map((l) => Number(/^UID FETCH (\d+)/.exec(l)![1]));
    expect(order).toEqual([1, 2, 3]);
    const ref = String(rig.row(id)['account_hash']).slice(0, 32);
    const sources = rig.fx.db.prepare("SELECT source_meta FROM items ORDER BY created_at, id").all().map((r) => JSON.parse((r as { source_meta: string }).source_meta) as { channel: string; sourceId: string });
    expect(sources.map((s) => s.channel)).toEqual(['imap', 'imap', 'imap']);
    expect(sources.map((s) => s.sourceId).sort()).toEqual([1, 2, 3].map((uid) => `${ref}:${rig.server.folder().uidValidity}:${uid}`));
    const second = await rig.poll(id);
    expect(second).toMatchObject({ outcome: 'ok', counts: { mode: 'incremental', captured: 0, duplicates: 0 } });
    expect(rig.view()).toMatchObject({ state: 'ok', lastError: null });
  });

  it('the Inbox starts from now by default: mail already there is left alone, mail that arrives later is captured', async () => {
    const rig = await start();
    addMail(rig.server, 'old one');
    addMail(rig.server, 'old two');
    const { id } = await rig.create();
    expect(await rig.poll(id)).toMatchObject({ counts: { captured: 0 } });
    expect(rig.notes()).toBe(0);
    addMail(rig.server, 'new one');
    expect(await rig.poll(id)).toMatchObject({ outcome: 'ok', counts: { mode: 'incremental', captured: 1 } });
    expect(rig.notes()).toBe(1);
  });

  it('an incremental poll takes only the new UIDs, and a reply joins the thread of its note', async () => {
    const rig = await start();
    const first = addMail(rig.server, 'the original', { messageId: 'root@mail.example.test' });
    const { id } = await rig.create({ includeExisting: true });
    await rig.poll(id);
    expect(rig.notes()).toBe(1);
    addMail(rig.server, 'a reply', { inReplyTo: 'root@mail.example.test', subject: 'Re: Quarterly numbers SUBJECT-MARKER' });
    addMail(rig.server, 'something else');
    const result = await rig.poll(id);
    expect(result.counts).toMatchObject({ mode: 'incremental', captured: 2 });
    expect(rig.notes()).toBe(2); // the reply appended a section to the first note
    expect(first).toBe(1);
    expect(rig.bodyFetches().map((l) => Number(/^UID FETCH (\d+)/.exec(l)![1]))).toEqual([1, 2, 3]);
  });

  it('a changed UIDVALIDITY is a bounded re-scan deduplicated by the Message-ID: nothing is added twice', async () => {
    const rig = await start();
    for (const body of ['a', 'b', 'c']) addMail(rig.server, body);
    const { id } = await rig.create({ includeExisting: true });
    await rig.poll(id);
    expect(rig.notes()).toBe(3);
    const before = rig.row(id)['uidvalidity'];
    rig.server.renumber();
    const result = await rig.poll(id);
    expect(result).toMatchObject({ outcome: 'ok', counts: { mode: 'resync', captured: 0, duplicates: 3 } });
    expect(rig.notes()).toBe(3);
    expect(rig.row(id)['uidvalidity']).not.toBe(before);
    expect(rig.row(id)).toMatchObject({ uidvalidity: rig.server.folder().uidValidity, last_uid: 3, walk: 'incremental' });
    expect(await rig.poll(id)).toMatchObject({ counts: { mode: 'incremental', captured: 0, duplicates: 0 } });
  });

  it('the re-scan after a UIDVALIDITY change reaches back only IMAP_RESCAN_MAX UIDs, never to UID 1', async () => {
    const rig = await start();
    addMail(rig.server, 'only');
    const { id } = await rig.create({ includeExisting: true });
    await rig.poll(id);
    const folder = rig.server.folder();
    folder.uidValidity += 1;
    folder.uidNext = 100_001;
    folder.messages = [{ uid: 100_000, raw: Buffer.from(rawOf('late@mail.example.test', 'late'), 'utf8'), flags: [] }];
    rig.server.lines.length = 0;
    const result = await rig.poll(id);
    expect(result.counts).toMatchObject({ mode: 'resync', captured: 1 });
    const listings = rig.server.lines.filter((l) => l.startsWith('UID FETCH') && !l.includes('BODY'));
    expect(listings.length).toBeGreaterThan(0);
    expect(Math.min(...listings.map((l) => Number(/^UID FETCH (\d+):/.exec(l)![1])))).toBe(100_000 - IMAP_RESCAN_MAX + 1); // exactly the newest IMAP_RESCAN_MAX UIDs
    expect(rig.row(id)['last_uid']).toBe(100_000);
  });

  it('a run cut off in the middle (the connection drops) resumes from last_uid: nothing is skipped and nothing is added twice', async () => {
    const rig = await start();
    for (const body of ['m1', 'm2', 'm3', 'm4']) addMail(rig.server, body);
    const { id } = await rig.create({ includeExisting: true });
    rig.server.dropOnFetchUid = 3;
    const cut = await rig.poll(id);
    expect(cut).toMatchObject({ outcome: 'backoff', counts: { captured: 2 } });
    expect(rig.row(id)).toMatchObject({ last_uid: 2, state: 'backoff', last_error: 'unavailable' });
    expect(rig.notes()).toBe(2);
    rig.server.dropOnFetchUid = undefined;
    const resumed = await rig.poll(id);
    expect(resumed).toMatchObject({ outcome: 'ok', counts: { captured: 2, duplicates: 0 } });
    expect(rig.notes()).toBe(4);
    expect(rig.row(id)['last_uid']).toBe(4);
  });

  it('a crash between the capture and the last_uid advance replays without duplicates and without downloading again', async () => {
    const rig = await start();
    for (const body of ['m1', 'm2', 'm3']) addMail(rig.server, body);
    const { id } = await rig.create({ includeExisting: true });
    await rig.poll(id);
    expect(rig.notes()).toBe(3);
    const receipts = rig.receipts();
    // The Hub died after capturing UIDs 2 and 3 but before it stored last_uid.
    rig.fx.db.prepare('UPDATE mail_imap_connections SET last_uid = 1 WHERE id = ?').run(id);
    rig.server.lines.length = 0;
    const replay = await rig.poll(id);
    expect(replay.counts).toMatchObject({ captured: 0, duplicates: 2, skipped: 0 });
    expect(rig.notes()).toBe(3);
    expect(rig.receipts()).toBe(receipts);
    expect(rig.bodyFetches()).toEqual([]); // the receipt answers before any download
    expect(rig.row(id)['last_uid']).toBe(3);
  });

  it('mail waits while the Hub is away: UIDs that arrived meanwhile are all captured at the next poll', async () => {
    const rig = await start();
    const { id } = await rig.create({ includeExisting: true });
    await rig.poll(id);
    for (let i = 0; i < 7; i += 1) addMail(rig.server, `while away ${i}`);
    rig.fx.advance(3 * 24 * 60 * 60_000);
    const result = await rig.connector.pollDue();
    expect(result.polled).toBe(1);
    expect(rig.notes()).toBe(7);
  });

  it('skips a message over 25 MiB from its LISTED size, without downloading it, and moves past it; a refused message is skipped for good and a crashed worker is retried', async () => {
    const rig = await start();
    addMail(rig.server, 'small one');
    const big = addMail(rig.server, 'claims to be huge');
    addMail(rig.server, 'small two');
    addMail(rig.server, 'refused', { subject: 'REFUSE this one' });
    rig.server.sizeLie.set(big, 25 * 1024 * 1024 + 1);
    const { id } = await rig.create({ includeExisting: true });
    const result = await rig.poll(id);
    expect(result).toMatchObject({ outcome: 'ok', counts: { captured: 2, skipped: 2 } });
    expect(rig.bodyFetches().some((l) => l.startsWith(`UID FETCH ${big} `))).toBe(false);
    expect(rig.row(id)['last_uid']).toBe(4);
    expect(rig.notes()).toBe(2);

    addMail(rig.server, 'worker will crash', { subject: 'CRASH here' });
    const crashed = await rig.poll(id);
    expect(crashed).toMatchObject({ outcome: 'backoff' });
    expect(rig.row(id)).toMatchObject({ last_uid: 4, last_error: 'unavailable' }); // not advanced: it is tried again
  });

  it('caps a run at its message budget and carries on at the next poll without skipping or repeating', async () => {
    const rig = await start({ caps: { messages: 3 } });
    for (let i = 0; i < 8; i += 1) addMail(rig.server, `bulk ${i}`);
    const { id } = await rig.create({ includeExisting: true });
    const runs: number[] = [];
    let guard = 0;
    for (;;) {
      const result = await rig.poll(id);
      runs.push(result.counts!.captured);
      if (result.outcome === 'ok' || guard++ > 6) break;
      expect(result.outcome).toBe('partial');
    }
    expect(runs).toEqual([3, 3, 2]);
    expect(rig.notes()).toBe(8);
    expect(rig.row(id)['last_uid']).toBe(8);
  });
});

describe('imap connector: failures and states', () => {
  it('a password the server now refuses is auth-failed: no retry, the sweep leaves it alone, entering it again restores it and keeps the position', async () => {
    const rig = await start();
    addMail(rig.server, 'first');
    const { id } = await rig.create({ includeExisting: true });
    await rig.poll(id);
    rig.server.failAuth = true;
    const result = await rig.poll(id);
    expect(result.outcome).toBe('error');
    expect(rig.view()).toMatchObject({ state: 'error', lastError: 'auth-failed', nextPollAt: null });
    const connections = rig.server.connections;
    expect(await rig.connector.pollDue()).toEqual({ polled: 0, attention: false });
    expect(rig.server.connections).toBe(connections);
    expect(rig.changes().map((c) => c['change'])).toContain('reauthorize-needed');
    rig.server.failAuth = false;
    const relinked = await rig.create({ includeExisting: true });
    expect(relinked.id).toBe(id);
    expect(rig.row(id)).toMatchObject({ last_uid: 1, state: 'never-polled', last_error: null });
    expect(await rig.poll(id)).toMatchObject({ outcome: 'ok', counts: { captured: 0 } });
    expect(rig.notes()).toBe(1);
  });

  it('a restored Hub has the record but not the password: auth-failed until it is entered again; an unreadable store is secret-unreadable', async () => {
    const rig = await start();
    const { id } = await rig.create();
    rig.secrets.passwords.clear();
    await rig.poll(id);
    expect(rig.view()).toMatchObject({ state: 'error', lastError: 'auth-failed' });
    rig.secrets.unreadable = true;
    await rig.poll(id);
    expect(rig.view()).toMatchObject({ lastError: 'secret-unreadable', state: 'error' });
    await expect(rig.connector.listFolders(id)).rejects.toMatchObject({ reason: 'unavailable' });
  });

  it('a folder that disappeared is folder-not-found', async () => {
    const rig = await start();
    rig.server.addFolder('Receipts');
    const { id } = await rig.create({ folder: 'Receipts' });
    rig.server.folders.delete('Receipts');
    await rig.poll(id);
    expect(rig.view()).toMatchObject({ state: 'error', lastError: 'folder-not-found' });
    expect(Date.parse(rig.view().nextPollAt!) - rig.fx.now()).toBe(15 * 60_000);
  });

  it('timeouts back off, doubling up to an hour, and the sweep waits for the time', async () => {
    const rig = await start({ timeoutMs: 300 });
    const { id } = await rig.create();
    const waits: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      rig.server.silentGreeting = true;
      const result = await rig.poll(id);
      expect(result.outcome).toBe('backoff');
      waits.push(Date.parse(rig.view().nextPollAt!) - rig.fx.now());
    }
    expect(waits).toEqual([5 * 60_000, 10 * 60_000, 20 * 60_000]);
    expect(rig.view()).toMatchObject({ state: 'backoff', lastError: expect.stringMatching(/^(unavailable|host-unreachable)$/) });
    const connections = rig.server.connections;
    expect(await rig.connector.pollDue()).toEqual({ polled: 0, attention: false });
    expect(rig.server.connections).toBe(connections);
    rig.server.silentGreeting = false;
    rig.fx.advance(21 * 60_000);
    expect((await rig.connector.pollDue()).polled).toBe(1);
    expect(rig.view()).toMatchObject({ state: 'ok', lastError: null, nextPollAt: null });
  });

  it('a server that stops answering mid-session is unavailable, not a hang', async () => {
    const rig = await start({ timeoutMs: 300 });
    const { id } = await rig.create();
    rig.server.stall.add('EXAMINE');
    const result = await rig.poll(id);
    expect(result.outcome).toBe('backoff');
    expect(rig.view().lastError).toBe('unavailable');
  });

  it('closes a session that outlives its run deadline', async () => {
    const fx = openCaptureFixture();
    open.push(fx);
    const server = new FakeImapServer({ mode: 'tls' });
    servers.push(server);
    await server.start();
    const secrets = new MemorySecrets();
    const connector = createImapConnector(fx.ctx, { mail: undefined, secrets, ca: server.certPem, timeouts: { connect: 5000, greeting: 5000, socket: 5000 }, runDeadlineMs: 200 });
    const view = await connector.create({ host: '127.0.0.1', port: server.port, security: 'tls', username: server.user, password: server.password, includeExisting: true }, OWNER);
    server.add(rawOf('slow@mail.example.test', 'x'));
    server.stall.add('UID FETCH');
    const result = await connector.pollNow(view.id, OWNER);
    expect(result.outcome).toBe('backoff');
  });

  it('pause, resume, folder list, folder change (tested first, position reset) and removal', async () => {
    const rig = await start();
    rig.server.addFolder('Receipts');
    rig.server.addFolder('Sent Items', '\\Sent');
    addMail(rig.server, 'in the receipts folder', { folder: 'Receipts' });
    const { id } = await rig.create();
    expect(rig.connector.setEnabled(id, false, OWNER)).toMatchObject({ enabled: false });
    expect(await rig.poll(id)).toMatchObject({ outcome: 'disabled', counts: null });
    expect(await rig.connector.pollDue()).toEqual({ polled: 0, attention: false });
    expect(rig.connector.setEnabled(id, true, OWNER)).toMatchObject({ enabled: true });

    const listed = await rig.connector.listFolders(id);
    expect(listed.folders.map((f) => f.path).sort()).toEqual(['INBOX', 'Receipts', 'Sent Items']); // [Gmail] is \Noselect and left out
    expect(listed.folders.find((f) => f.path === 'Sent Items')).toMatchObject({ specialUse: '\\Sent' });
    expect(listed.truncated).toBe(false);

    await expect(rig.connector.setFolder(id, { folder: 'Nope' }, OWNER)).rejects.toMatchObject({ reason: 'imap-folder-not-found' });
    expect(rig.view().folder).toBe('INBOX');
    const moved = await rig.connector.setFolder(id, { folder: 'Receipts' }, OWNER);
    expect(moved).toMatchObject({ folder: 'Receipts', state: 'never-polled' });
    expect(rig.row(id)).toMatchObject({ last_uid: 0, walk: 'initial' });
    expect(await rig.poll(id)).toMatchObject({ counts: { mode: 'initial', captured: 1 } });

    expect(rig.changes().map((c) => c['change'])).toEqual(['linked', 'disabled', 'enabled', 'folder-changed']);
    expect(await rig.connector.remove(id, OWNER)).toEqual({ removed: true });
    expect(rig.secrets.passwords.size).toBe(0);
    expect(rig.connector.list().connections).toEqual([]);
    expect(rig.expected.at(-1)).toBe(false);
    expect(rig.notes()).toBe(1); // what was captured stays
    expect(rig.changes().at(-1)).toMatchObject({ change: 'removed' });
  });

  it('polls one connection at a time: a second poll while one runs is busy', async () => {
    const rig = await start();
    addMail(rig.server, 'x');
    const { id } = await rig.create({ includeExisting: true });
    const [a, b] = await Promise.all([rig.poll(id), rig.poll(id)]);
    expect([a.outcome, b.outcome].sort()).toEqual(['busy', 'ok']);
  });
});

describe('imap connector: read-only by construction, and nothing secret leaks', () => {
  it('the session exposes no verb but open, list, read and close, and uses EXAMINE and BODY.PEEK', async () => {
    const server = new FakeImapServer({ mode: 'tls' });
    servers.push(server);
    await server.start();
    server.add(rawOf('x@mail.example.test', 'hello'));
    const session = await openImapSession({ host: '127.0.0.1', port: server.port, security: 'tls', username: server.user, password: server.password, allowSelfSigned: false, ca: server.certPem });
    expect(Object.keys(session).sort()).toEqual(['close', 'fetchSource', 'hostClass', 'listFolders', 'listRange', 'open']);
    expect(await session.open('INBOX')).toMatchObject({ uidNext: 2, exists: 1 });
    expect(await session.listRange(1, 5)).toEqual([{ uid: 1, size: expect.any(Number) }]);
    expect(Buffer.from((await session.fetchSource(1))!).toString('utf8')).toContain('hello');
    expect(await session.fetchSource(99)).toBeNull();
    await session.close();
    expect(server.commands).toContain('EXAMINE');
    expect(server.commands).not.toContain('SELECT');
    expect(server.lines.filter((l) => /BODY/.test(l)).every((l) => l.includes('BODY.PEEK[]') && !/BODY\[/.test(l))).toBe(true);
  });

  it('a whole life of the connector (create, folders, folder change, first sync, incremental, resync, failures, removal) sends only read commands and sets no flag', async () => {
    const rig = await start();
    rig.server.addFolder('Receipts');
    for (const body of ['a', 'b', 'c']) addMail(rig.server, body);
    const { id } = await rig.create({ includeExisting: true });
    await rig.connector.listFolders(id);
    await rig.poll(id);
    addMail(rig.server, 'later');
    await rig.poll(id);
    rig.server.renumber();
    await rig.poll(id);
    await rig.connector.setFolder(id, { folder: 'Receipts' }, OWNER);
    rig.server.failAuth = true;
    await rig.poll(id);
    await rig.connector.remove(id, OWNER);
    const allowed = new Set(['CAPABILITY', 'STARTTLS', 'LOGIN', 'AUTHENTICATE', 'ID', 'NAMESPACE', 'ENABLE', 'LIST', 'LSUB', 'STATUS', 'EXAMINE', 'UID FETCH', 'FETCH', 'UID SEARCH', 'SEARCH', 'NOOP', 'LOGOUT']);
    expect(rig.server.commands.filter((c) => !allowed.has(c))).toEqual([]);
    expect(rig.server.mutatingCommands).toEqual([]);
    expect(rig.server.commands.filter((c) => c === 'EXAMINE').length).toBeGreaterThan(3);
    expect(rig.server.commands).not.toContain('CLOSE');
    for (const folder of rig.server.folders.values()) for (const message of folder.messages) expect(message.flags).toEqual([]);
    expect(rig.server.lines.filter((l) => /BODY/.test(l)).every((l) => l.includes('BODY.PEEK[]') && !/BODY\[/.test(l))).toBe(true);
  });

  it('the password, the user name and the server text appear in no audit row, answer, error or record', async () => {
    const rig = await start();
    addMail(rig.server, 'something');
    const created = await rig.create({ includeExisting: true });
    await rig.poll(created.id);
    rig.server.failAuth = true;
    await rig.poll(created.id);
    rig.server.failAuth = false;
    const errors: string[] = [];
    for (const attempt of [() => rig.create({ password: 'hunter2 TOP-SECRET' }), () => rig.create({ folder: 'Missing' }), () => rig.connector.setFolder(created.id, { folder: 'Missing' }, OWNER)]) {
      try { await attempt(); } catch (error) { errors.push(`${(error as Error).message} ${JSON.stringify(error)}`); }
    }
    // The record keeps the user name (the login needs it, it is not a secret); nothing ELSE may hold it, and nothing at all may hold the password or the server's words.
    const record = JSON.stringify(rig.fx.db.prepare('SELECT * FROM mail_imap_connections').all());
    const haystack = `${rig.everything()} ${errors.join(' ')} ${JSON.stringify(rig.fx.db.prepare('SELECT * FROM jobs').all())}`;
    for (const secret of [rig.server.password, 'hunter2', 'TOP-SECRET', 'AUTHENTICATIONFAILED', 'Invalid credentials', 'Mailbox does not exist']) {
      expect(haystack, secret).not.toContain(secret);
      expect(record, secret).not.toContain(secret);
    }
    expect(haystack).not.toContain(rig.server.user);
    expect(record).toContain(rig.server.user);
    expect(rig.polled().length).toBeGreaterThan(0);
    expect(JSON.stringify(rig.polled())).not.toMatch(/uid|folder|subject|SUBJECT-MARKER/i);
  });

  it('a quiet five-minute poll writes no audit row', async () => {
    const rig = await start();
    const { id } = await rig.create();
    await rig.poll(id);
    await rig.poll(id);
    expect(rig.polled()).toEqual([]);
  });
});
