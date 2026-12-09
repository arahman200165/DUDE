import { expect } from 'vitest';
import { noteStateToMarkdown } from '@dude/savesphere-doc';
import { GRAPH_CONSUMER_TENANT_ID } from '@dude/contracts/hub';
import { openCaptureFixture } from '../savesphere/capture/capture-fixture.js';
import type { CaptureFixture } from '../savesphere/capture/capture-fixture.js';
import { createMailCaptureService } from '../savesphere/mail/mail-capture-service.js';
import type { MailCaptureService } from '../savesphere/mail/mail-capture-service.js';
import { createMailIngestService } from '../savesphere/mail/mail-ingest-service.js';
import type { MailIngestService } from '../savesphere/mail/mail-ingest-service.js';
import type { MailParser } from '../savesphere/mail/mail-parser.js';
import { parsedMail } from '../savesphere/mail/mail-fixtures.js';
import { FAKE_CLIENT_SECRET, FakeGoogle } from '../savesphere/mail/gmail/fake-google.js';
import { createGmailConnector } from '../savesphere/mail/gmail/gmail-connector.js';
import type { GmailConnector, GmailSecrets } from '../savesphere/mail/gmail/gmail-connector.js';
import { GOOGLE_GMAIL_ENDPOINTS } from '../savesphere/mail/gmail/gmail-oauth.js';
import { FakeGraph } from '../savesphere/mail/graph/fake-graph.js';
import { createGraphConnector } from '../savesphere/mail/graph/graph-connector.js';
import type { GraphConnector, GraphSecrets } from '../savesphere/mail/graph/graph-connector.js';
import { MICROSOFT_GRAPH_ENDPOINTS } from '../savesphere/mail/graph/graph-oauth.js';
import { FakeImapServer } from '../savesphere/mail/imap/fake-imap-server.js';
import { createImapConnector } from '../savesphere/mail/imap/imap-connector.js';
import type { ImapConnector, ImapSecrets } from '../savesphere/mail/imap/imap-connector.js';

/**
 * Spec kit of the Track B mail suites (32-SS3, Milestone 911, PD-200): ONE capture database with the ONE mail capture service behind every mail channel at once (the `save@` ingest service, the Gmail,
 * Microsoft Graph and IMAP connectors over the existing fakes `fake-google.ts`, `fake-graph.ts` and `fake-imap-server.ts`), driven through a common `deliver(raw)` so a scenario is written once
 * and runs for every channel, and a message that arrives through two channels meets in the same tables. Never imported by production code.
 */
export const OWNER = { kind: 'owner' as const, id: 'owner-1' };
export const ADDRESS = 'owner@example.test';
export const SENDER = 'alice@example.test';
const ORIGIN = 'https://hub.example.test';
const RECEIPTS = 'AAMk-receipts';
const CLIENT_ID = '22222222-3333-4444-5555-666666666666';
export const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

let counter = 0;
export interface Msg { id: string; subject: string; body: string; inReplyTo?: string; from?: string }
export const nextMessageId = (prefix = 'm'): string => `${prefix}${Date.now().toString(36)}${(counter += 1).toString(36)}@mail.example.test`;
export const msg = (o: Partial<Msg> = {}): Msg => ({ id: o.id ?? nextMessageId(), subject: o.subject ?? 'Plan for the week', body: o.body ?? 'We should meet on Tuesday.', ...(o.inReplyTo === undefined ? {} : { inReplyTo: o.inReplyTo }), ...(o.from === undefined ? {} : { from: o.from }) });
export const reply = (to: Msg, o: Partial<Msg> = {}): Msg => msg({ subject: `Re: ${to.subject}`, body: 'Tuesday works for me.', inReplyTo: to.id, ...o });
export const rawOf = (m: Msg): Uint8Array =>
  enc(`Message-ID: <${m.id}>\r\nFrom: ${m.from ?? `Alice Example <${SENDER}>`}\r\nSubject: ${m.subject}\r\n${m.inReplyTo === undefined ? '' : `In-Reply-To: <${m.inReplyTo}>\r\nReferences: <${m.inReplyTo}>\r\n`}\r\n${m.body}\r\n`);

/** The mail parser worker as a function: reads the few headers `rawOf` writes (the worker has its own specs). */
export const stubParser: MailParser = async (raw) => {
  const text = new TextDecoder().decode(raw);
  const [head = '', ...rest] = text.split('\r\n\r\n');
  const header = (name: string): string | null => new RegExp(`^${name}: <?([^>\\r\\n]*)>?`, 'mi').exec(head)?.[1] ?? null;
  const from = /^From: .*?<([^>\r\n]+)>/mi.exec(head)?.[1] ?? null;
  const parent = header('In-Reply-To');
  const body = rest.join('\r\n\r\n').trim();
  return {
    ok: true,
    mail: parsedMail({
      messageId: header('Message-ID'), subject: header('Subject') ?? '', inReplyTo: parent, references: parent === null ? [] : [parent], from: from === null ? null : { name: 'Alice Example', address: from },
      text: body, body: { kind: 'plain', value: body },
    }),
  };
};

class Tokens implements GmailSecrets, GraphSecrets {
  readonly tokens = new Map<string, string>();
  getToken(id: string): string | null { return this.tokens.get(id) ?? null; }
  putToken(id: string, token: string): void { this.tokens.set(id, token); }
  deleteToken(id: string): boolean { return this.tokens.delete(id); }
}
class Passwords implements ImapSecrets {
  readonly passwords = new Map<string, string>();
  getPassword(id: string): string | null { return this.passwords.get(id) ?? null; }
  putPassword(id: string, password: string): void { this.passwords.set(id, password); }
  deletePassword(id: string): boolean { return this.passwords.delete(id); }
}

export type MailChannelName = 'ingest' | 'gmail' | 'graph-mail' | 'imap';
export const MAIL_CHANNELS: readonly MailChannelName[] = ['ingest', 'gmail', 'graph-mail', 'imap'];

export interface ChannelDriver {
  readonly name: MailChannelName;
  /** The capture service's channel word (what `capture_events.channel` holds). */
  readonly channel: 'mail-forward' | 'gmail' | 'graph-mail' | 'imap';
  /** A second delivery of the same Message-ID is a NEW source (a `seen-again` event) for the connectors; for ingest it is the same key, so a replay that writes nothing. */
  readonly copyIsNewSource: boolean;
  /** The raw message reaches the channel and the channel captures it (a poll for the connectors, a post for ingest). `thread` groups Gmail messages like Gmail does. */
  deliver(raw: Uint8Array, options?: { thread?: string; replyToTracked?: boolean }): Promise<void>;
  /** Several messages arrive, then the channel runs until it has taken them all (a run is capped at 50 messages, so a big batch takes more than one). */
  deliverMany(raws: readonly Uint8Array[]): Promise<void>;
  /** The channel runs again with nothing new. */
  poll(): Promise<void>;
  /** The Hub crashed between the capture and the cursor advance: put the cursor back and run again (ingest: the Worker's retry of everything sent so far). */
  rewind(): Promise<void>;
  /** The provider invalidated the cursor (Gmail history 404, Graph delta 410, IMAP UIDVALIDITY change; ingest has none: the sender's retry queue replays). */
  reset(): Promise<void>;
}

export interface MailChannels {
  fx: CaptureFixture;
  mail: MailCaptureService;
  ingest: MailIngestService;
  drivers: Record<MailChannelName, ChannelDriver>;
  /** The next commit throws once (a crash between the staged blobs and the transaction). */
  crash: { next: boolean };
  google: FakeGoogle;
  graph: FakeGraph;
  imap: FakeImapServer;
  gmailConnector: GmailConnector;
  graphConnector: GraphConnector;
  imapConnector: ImapConnector;
  tokens: Tokens;
  passwords: Passwords;
  /** Every HTTP-ish request the fakes saw, for the read-only assertions. */
  close(): Promise<void>;
}

export interface OpenChannelsOptions {
  parse?: MailParser;
  /** The Hub's DKIM verifier for the ingest service (default: none, so only the Worker verdict authenticates). */
  dkim?: Parameters<typeof createMailIngestService>[1]['dkim'];
  /** Authenticate ingest mail as the Worker would (default `dmarc=pass`). */
  cfAuth?: 'dmarc=pass' | 'dmarc=fail' | 'dmarc=none' | 'unavailable';
  /** Do not list the sender on the ingest allowlist. */
  emptyAllowlist?: boolean;
}

/** Runs a poll until one run no longer ends `partial` (the per-run cap stops a run cleanly and the next one carries on), at most 40 times. */
async function runUntilIdle(poll: () => Promise<{ outcome: string }>): Promise<void> {
  for (let round = 0; round < 40; round += 1) if ((await poll()).outcome !== 'partial') return;
}

export async function openMailChannels(options: OpenChannelsOptions = {}): Promise<MailChannels> {
  const crash = { next: false };
  const fx = openCaptureFixture();
  let blocks = 0;
  const parse = options.parse ?? stubParser;
  const mail = createMailCaptureService(fx.ctx, {
    items: fx.items, attachments: fx.attachments, docs: fx.docs, blobs: fx.blobs, makeBlockId: () => `kblk${(++blocks).toString(36).padStart(5, '0')}`, parse,
    hooks: { beforeCommit: () => { if (crash.next) { crash.next = false; throw new Error('simulated crash before commit'); } } },
  });
  const ingest = createMailIngestService(fx.ctx, { capture: mail, parse, ...(options.dkim === undefined ? {} : { dkim: options.dkim }) });
  if (options.emptyAllowlist !== true) ingest.setAllowlist([SENDER], OWNER);
  const cfAuth = options.cfAuth ?? 'dmarc=pass';
  const sent: Uint8Array[] = [];

  // ---- ingest (the save@ route's service) ----
  const ingestDriver: ChannelDriver = {
    name: 'ingest', channel: 'mail-forward', copyIsNewSource: false,
    async deliver(raw) { sent.push(raw); await ingest.ingest({ raw, cfAuth, tokenId: 'tok-mail-1' }).catch(() => undefined); },
    async deliverMany(raws) { for (const raw of raws) await ingestDriver.deliver(raw); },
    async poll() { /* push channel: nothing to poll */ },
    async rewind() { for (const raw of sent) await ingest.ingest({ raw, cfAuth, tokenId: 'tok-mail-1' }).catch(() => undefined); },
    async reset() { for (const raw of [...sent].reverse()) await ingest.ingest({ raw, cfAuth, tokenId: 'tok-mail-1' }).catch(() => undefined); },
  };

  // ---- gmail ----
  const google = new FakeGoogle();
  google.email = ADDRESS;
  const tokens = new Tokens();
  const gmailConnector = createGmailConnector(fx.ctx, {
    mail, google: () => ({ state: 'ready', clientId: 'client-id.apps.example', clientSecret: FAKE_CLIENT_SECRET, redirectOrigin: ORIGIN }), secrets: tokens, fetch: google.fetch,
    endpoints: GOOGLE_GMAIL_ENDPOINTS, markSecretExpected: () => undefined,
  });
  const started = gmailConnector.startConsent({}, OWNER);
  const done = await gmailConnector.authorizations.handleCallback({ state: new URL(started.authorizationUrl).searchParams.get('state')!, code: 'code-ok', error: undefined });
  expect(done.result).toBe('authorized');
  const gmailId = gmailConnector.consentStatus(started.pendingId).connectionId!;
  const baseHistory = google.historyId;
  let gmailThreads = 0;
  let lastThread = '';
  const gmailDriver: ChannelDriver = {
    name: 'gmail', channel: 'gmail', copyIsNewSource: true,
    async deliver(raw, o = {}) {
      const thread = o.thread ?? (o.replyToTracked === true ? lastThread : `t${(gmailThreads += 1)}`);
      lastThread = thread;
      google.addMessage({ threadId: thread, labelIds: o.replyToTracked === true ? ['INBOX'] : ['INBOX', 'Label_7'], raw });
      await gmailConnector.pollNow(gmailId, OWNER);
    },
    async deliverMany(raws) {
      for (const raw of raws) google.addMessage({ threadId: `t${(gmailThreads += 1)}`, labelIds: ['INBOX', 'Label_7'], raw });
      await runUntilIdle(() => gmailConnector.pollNow(gmailId, OWNER));
    },
    async poll() { await gmailConnector.pollNow(gmailId, OWNER); },
    async rewind() {
      fx.db.prepare('UPDATE mail_connections SET history_id = ?, sync_cursor = NULL WHERE id = ?').run(baseHistory, gmailId);
      await gmailConnector.pollNow(gmailId, OWNER);
    },
    async reset() { google.expireHistory(); await gmailConnector.pollNow(gmailId, OWNER); },
  };

  // ---- graph (Outlook folder) ----
  const graph = new FakeGraph();
  graph.email = ADDRESS;
  graph.tenantId = GRAPH_CONSUMER_TENANT_ID;
  const graphConnector = createGraphConnector(fx.ctx, {
    mail, capture: fx.capture, origin: () => ORIGIN, secrets: tokens, fetch: graph.fetch, endpoints: MICROSOFT_GRAPH_ENDPOINTS, markSecretExpected: () => undefined, sleep: () => Promise.resolve(), random: () => 0,
  });
  const gStarted = graphConnector.startConsent({ clientId: CLIENT_ID, authority: 'consumers', folderId: RECEIPTS }, OWNER);
  const gDone = await graphConnector.authorizations.handleCallback({ state: new URL(gStarted.authorizationUrl).searchParams.get('state')!, code: 'code-ok', error: undefined });
  expect(gDone.result).toBe('authorized');
  const graphId = graphConnector.consentStatus(gStarted.pendingId).connectionId!;
  const graphDriver: ChannelDriver = {
    name: 'graph-mail', channel: 'graph-mail', copyIsNewSource: true,
    async deliver(raw) { graph.addMessage({ raw, folderId: RECEIPTS }); await graphConnector.pollNow(graphId, OWNER); },
    async deliverMany(raws) {
      for (const raw of raws) graph.addMessage({ raw, folderId: RECEIPTS });
      await runUntilIdle(() => graphConnector.pollNow(graphId, OWNER));
    },
    async poll() { await graphConnector.pollNow(graphId, OWNER); },
    async rewind() { fx.db.prepare('UPDATE mail_graph_connections SET delta_link = NULL, sync_cursor = NULL WHERE id = ?').run(graphId); await graphConnector.pollNow(graphId, OWNER); },
    async reset() { graph.expireDelta(); await graphConnector.pollNow(graphId, OWNER); },
  };

  // ---- imap ----
  const imap = new FakeImapServer({ mode: 'tls' });
  await imap.start();
  const passwords = new Passwords();
  const imapConnector = createImapConnector(fx.ctx, {
    mail, secrets: passwords, markSecretExpected: () => undefined, timeouts: { connect: 4000, greeting: 4000, socket: 4000 }, ca: imap.certPem,
  });
  const created = await imapConnector.create({ host: '127.0.0.1', port: imap.port, security: 'tls', username: imap.user, password: imap.password, includeExisting: true }, OWNER);
  const imapId = created.id;
  const imapDriver: ChannelDriver = {
    name: 'imap', channel: 'imap', copyIsNewSource: true,
    async deliver(raw) { imap.add(Buffer.from(raw)); await imapConnector.pollNow(imapId, OWNER); },
    async deliverMany(raws) {
      for (const raw of raws) imap.add(Buffer.from(raw));
      await runUntilIdle(() => imapConnector.pollNow(imapId, OWNER));
    },
    async poll() { await imapConnector.pollNow(imapId, OWNER); },
    async rewind() { fx.db.prepare('UPDATE mail_imap_connections SET last_uid = 0 WHERE id = ?').run(imapId); await imapConnector.pollNow(imapId, OWNER); },
    async reset() { imap.renumber(); await imapConnector.pollNow(imapId, OWNER); },
  };

  return {
    fx, mail, ingest, crash, google, graph, imap, gmailConnector, graphConnector, imapConnector, tokens, passwords,
    drivers: { ingest: ingestDriver, gmail: gmailDriver, 'graph-mail': graphDriver, imap: imapDriver },
    async close() { fx.close(); await imap.stop(); },
  };
}

// ---- assertions on the final database state --------------------------------------------------------------------------

export const markdownOf = (fx: CaptureFixture, itemId: string): string => noteStateToMarkdown(fx.docs.getState(itemId).state);

export interface MailState {
  items: number;
  sections: number;
  attachments: number;
  messages: number;
  threads: number;
  captured: number;
  seenAgain: number;
  receipts: number;
  blobRefs: number;
}
export function mailState(fx: CaptureFixture): MailState {
  const sections = fx.rows<{ id: string }>('SELECT id FROM items').reduce((n, row) => n + (markdownOf(fx, row.id).match(/^## /gm)?.length ?? 0), 0);
  return {
    items: fx.count('items'), sections, attachments: fx.count('attachments'), messages: fx.count('mail_messages'), threads: fx.count('mail_threads'),
    captured: fx.count('capture_events', "kind = 'captured'"), seenAgain: fx.count('capture_events', "kind = 'seen-again'"), receipts: fx.count('capture_receipts'), blobRefs: fx.count('blob_refs'),
  };
}

/** Puts every note out of the inbox (the owner triaged it), so a later bump is visible. */
export const triage = (fx: CaptureFixture): void => { fx.db.prepare('UPDATE items SET inbox_at = NULL, inbox_reason = NULL').run(); };
export const inboxOf = (fx: CaptureFixture, itemId: string): { inbox_at: string | null; inbox_reason: string | null } =>
  fx.rows<{ inbox_at: string | null; inbox_reason: string | null }>('SELECT inbox_at, inbox_reason FROM items WHERE id = ?', itemId)[0]!;
export const onlyItemId = (fx: CaptureFixture): string => {
  const rows = fx.rows<{ id: string }>('SELECT id FROM items');
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
};
