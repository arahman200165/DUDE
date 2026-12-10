import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { HUB_AUDIT_EVENTS, MAIL_INGEST_MAX_BYTES, saveSphereBlobServing } from '@dude-devtools/contracts/hub';
import { createDkimVerifier } from '../savesphere/mail/dkim-verifier.js';
import { ed25519, fakeDns, plainMessage, signed } from '../savesphere/mail/dkim-fixtures.js';
import { createImapConnector } from '../savesphere/mail/imap/imap-connector.js';
import { FakeImapServer } from '../savesphere/mail/imap/fake-imap-server.js';
import { PNG_BYTES, multipartMessage, nestedBomb } from '../savesphere/mail/mail-fixtures.js';
import { createMailParser } from '../savesphere/mail/mail-parser.js';
import type { MailParser } from '../savesphere/mail/mail-parser.js';
import { createMailSlots } from '../savesphere/mail/mail-slots.js';
import { HUB_VECTORS, MAIL_VECTORS } from '../savesphere/processing/hostile-vectors.js';
import { buildTestExtractionBundle, testExtractionCommand } from '../savesphere/processing/test-extraction-bundle.js';
import { createWorkerPool } from '../workers/worker-pool.js';
import type { WorkerPool, WorkerRunRequest, WorkerRunner } from '../workers/worker-pool.js';
import { hubLoggerOptions } from './logger.js';
import { deviceBearerFor, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';
import { MAIL_CHANNELS, OWNER, SENDER, enc, markdownOf, mailState, msg, nextMessageId, openMailChannels, rawOf } from '../savesphere/mail/mail-suite-kit.js';
import type { MailChannelName, MailChannels } from '../savesphere/mail/mail-suite-kit.js';

/**
 * The mail security suite (32-SS3, Milestone 911, PD-192, PD-200): hostile mail through the WHOLE pipeline for every channel (the `save@` ingest service, Gmail, Microsoft Graph, IMAP), with the REAL
 * worker-pool parser and the real DKIM verifier (over a fake key resolver, so nothing asks DNS). It proves, on the stored result and not on a converter's return value: the 56 hostile HTML vectors of the
 * two spikes leave no script, handler, `javascript:` link or remote image in the stored note, its Yjs document or the export rendering of it; remote content is never fetched (a canary HTTP server on
 * loopback and a `fetch` spy both see nothing); a forged `Authentication-Results`, `From` or `x-dude-cf-auth` inside a message is ignored; the `ingest:mail` token reaches one route and no other credential
 * reaches it; the sender allowlist drops (counted, audited, 2xx); a DKIM failure or an `l=` tail never authenticates; MIME bombs, oversize and unparseable mail are audited drops that are never retried;
 * no credential or mail content reaches a log line, an audit row, the outbox or a connection record; every connector is read-only by construction; and the IMAP host policy refuses forbidden addresses.
 */
const GENEROUS = { perMinute: 6_000_000, burst: 1_000_000 };
const scratch = mkdtempSync(path.join(os.tmpdir(), 'ss-mail-sec-'));
const dns = fakeDns();
const runKinds: string[] = [];
let bundle: string;
let pool: WorkerPool;
let realParse: MailParser;
let runner: WorkerRunner;
let slots: ReturnType<typeof createMailSlots>;
let canary: http.Server;
let canaryPort = 0;
const canaryHits: string[] = [];
const parses = (): number => runKinds.filter((k) => k === 'mail.parse').length;
const TIMEOUT = 120_000;

beforeAll(async () => {
  bundle = await buildTestExtractionBundle();
  pool = createWorkerPool({ scratchRoot: path.join(scratch, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size: 2 });
  await pool.start();
  runner = { run: (request: WorkerRunRequest, options) => { runKinds.push(request.kind); return pool.run(request, options); }, shutdown: () => pool.shutdown() };
  slots = createMailSlots();
  realParse = createMailParser({ workers: runner, workDir: path.join(scratch, 'work'), slots });
  canary = http.createServer((req, res) => { canaryHits.push(`${req.method} ${req.url}`); res.writeHead(200, { 'content-type': 'image/gif' }); res.end('GIF89a'); });
  await new Promise<void>((resolve) => canary.listen(0, '127.0.0.1', resolve));
  canaryPort = (canary.address() as AddressInfo).port;
}, TIMEOUT);
afterAll(async () => {
  await new Promise<void>((resolve) => canary.close(() => resolve()));
  await pool.shutdown();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const open: MailChannels[] = [];
async function channels(options: Parameters<typeof openMailChannels>[0] = {}): Promise<MailChannels> {
  const c = await openMailChannels({ parse: realParse, ...options });
  open.push(c);
  return c;
}
afterEach(async () => { while (open.length > 0) await open.pop()!.close(); });

// ---- hostile HTML -----------------------------------------------------------------------------------------------------------------------------------------------

const remote = (kind: string): string => `http://127.0.0.1:${canaryPort}/${kind}`;
/** Every way a mail can make a client fetch something by itself, aimed at a loopback canary; each is its OWN message (an unclosed element would swallow the rest of a shared document). */
const remoteCases = (): Array<readonly [string, string]> => [
  ['img', `<img src="${remote('img')}" alt="tracking pixel">`], ['srcset', `<img srcset="${remote('srcset')} 1x, ${remote('srcset2')} 2x" src="${remote('img2')}">`],
  ['stylesheet link', `<link rel="stylesheet" href="${remote('css')}">`], ['style background', `<p style="background:url(${remote('bg')})">styled</p>`],
  ['video', `<video poster="${remote('poster')}" src="${remote('video')}"></video>`], ['audio', `<audio src="${remote('audio')}"></audio>`], ['iframe', `<iframe src="${remote('frame')}"></iframe>`],
  ['script src', `<script src="${remote('script')}"></script>`], ['protocol relative', `<img src="//127.0.0.1:${canaryPort}/proto">`], ['body background', `<body background="${remote('body')}">`],
  ['table background', `<table background="${remote('table')}"><tr><td>t</td></tr></table>`], ['input image', `<input type="image" src="${remote('input')}">`],
  ['object', `<object data="${remote('object')}"></object>`], ['embed', `<embed src="${remote('embed')}">`], ['svg image', `<svg><image href="${remote('svgimg')}"/></svg>`],
  ['style import', `<style>@import url(${remote('import')}); body { background: url(${remote('stylebg')}) }</style>`], ['meta refresh', `<meta http-equiv="refresh" content="0;url=${remote('refresh')}">`],
];

const ALL_VECTORS: Array<readonly [string, string]> = [...HUB_VECTORS, ...MAIL_VECTORS];
const caseMessages = (): Array<{ name: string; raw: Uint8Array }> => [...ALL_VECTORS, ...remoteCases().map(([n, html]) => [`remote: ${n}`, html] as const)].map(([name, html], i) => ({
  name, raw: multipartMessage({ text: `before ${i}`, html: `<p>before ${i}</p>${html}`, fields: { messageId: `<${nextMessageId(`case${i}-`)}>`, from: `Alice Example <${SENDER}>`, subject: `case ${i} ${name.replace(/[^\w ]/g, '')}` } }),
}));

const BACKSLASH = String.fromCharCode(92);
function withoutFences(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = /^(`{3,})\s*$/.exec(line)?.[1];
    if (fence === null && marker !== undefined) { fence = marker; continue; }
    if (fence !== null && marker === fence) { fence = null; continue; }
    if (fence === null) out.push(line);
  }
  return out.join('\n');
}
const hasUnescapedLt = (text: string): boolean => { for (let i = 0; i < text.length; i += 1) if (text[i] === '<' && text[i - 1] !== BACKSLASH) return true; return false; };
const targets = (text: string): string[] => [...text.matchAll(/(?<!\\)\]\(([^)]*)\)/g)].map((m) => m[1]!);

/** What a stored note may never contain, however it is looked at: markup, an event handler, a script scheme, a non-http link target, an image embed of a remote address. */
function assertInert(label: string, markdown: string): void {
  const text = withoutFences(markdown);
  expect(hasUnescapedLt(text), `${label}: unescaped < in the text`).toBe(false);
  for (const target of targets(markdown)) expect(/^(https?:|mailto:|\.\.\/|\/api\/v1\/savesphere\/blobs\/)/i.test(target), `${label}: link target ${target}`).toBe(true);
  expect(/(?<!\\)!\[/.test(markdown), `${label}: an image embed`).toBe(false);
  expect(/\bon[a-z]+\s*=/i.test(markdown), `${label}: an event handler`).toBe(false);
  expect(/javascript:|vbscript:|data:text|data:image/i.test(markdown.replace(/\[image: [^\]]*\]/g, '')), `${label}: a script or data scheme`).toBe(false);
}

/** The text a Yjs update holds, so a mark attribute or an embed that never reaches the Markdown is still seen. */
const docBytesAsText = (c: MailChannels, itemId: string): string => Buffer.from(Y.encodeStateAsUpdate(c.fx.docOf(itemId))).toString('utf8');

describe('hostile mail, end to end, on every channel', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  afterEach(() => { fetchSpy?.mockRestore(); });

  it.each(MAIL_CHANNELS)('%s: the 56 hostile vectors and 17 remote references, one message each, leave inert notes, no fetch and no canary hit', async (name: MailChannelName) => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    const c = await channels();
    canaryHits.length = 0;
    const cases = caseMessages();
    await c.drivers[name].deliverMany(cases.map((x) => x.raw));
    const rows = c.fx.rows<{ id: string; title: string }>('SELECT id, title FROM items');
    expect(rows).toHaveLength(cases.length);
    expect(mailState(c.fx)).toMatchObject({ items: cases.length, messages: cases.length, attachments: cases.length });
    for (const row of rows) {
      const markdown = markdownOf(c.fx, row.id);
      expect(markdown, row.title).toContain('before');
      assertInert(`${name} ${row.title}`, markdown);
      const bytes = docBytesAsText(c, row.id);
      expect(/href[^a-z]{0,6}(javascript|vbscript|data|file|intent):/i.test(bytes), `${name} ${row.title}: a script link target in the document`).toBe(false);
    }
    // Nothing was fetched: not by the Hub process (the spy), not by the worker child (the canary on loopback saw nothing).
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(canaryHits).toEqual([]);
  }, 240_000);

  it.each(MAIL_CHANNELS)('%s: a mail with attachments of risky types stores them all as opaque downloads, the raw .eml too, and the export rendering links them as plain files', async (name: MailChannelName) => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    const c = await channels();
    canaryHits.length = 0;
    const id = nextMessageId('att');
    const raw = multipartMessage({
      text: 'see attachments', html: `<p>see attachments</p><img src="cid:logo@x"><img src="${remote('att-img')}">`,
      files: [
        { name: 'evil.html', type: 'text/html', bytes: enc('<script>alert(1)</script>') }, { name: 'evil.svg', type: 'image/svg+xml', bytes: enc('<svg onload="alert(1)"/>') },
        { name: 'run.js', type: 'application/javascript', bytes: enc('alert(1)') }, { name: 'setup.exe', type: 'application/x-msdownload', bytes: enc('MZ') }, { name: 'doc.pdf', type: 'application/pdf', bytes: enc('%PDF-1.4') },
      ],
      inline: [{ cid: 'logo@x', name: 'logo.png', type: 'image/png', bytes: PNG_BYTES }],
      fields: { messageId: `<${id}>`, from: `Alice Example <${SENDER}>`, subject: 'attachments' },
    });
    await c.drivers[name].deliver(raw);
    const itemId = c.fx.rows<{ id: string }>('SELECT id FROM items')[0]!.id;
    const stored = c.fx.rows<{ name: string; media_type: string }>('SELECT name, media_type FROM attachments');
    expect(stored.map((a) => a.name).sort()).toEqual(expect.arrayContaining(['evil.html', 'evil.svg', 'run.js', 'setup.exe', 'doc.pdf', 'logo.png']));
    expect(stored.some((a) => a.media_type === 'message/rfc822')).toBe(true);
    for (const a of stored) {
      const serving = saveSphereBlobServing(a.media_type, 'inline');
      if (a.media_type === 'image/png' || a.media_type === 'application/pdf') continue;
      // Even when the caller asks for `inline`: a download, and never a type a browser would run (SVG keeps its own type but only ever as an attachment).
      expect([a.name, serving.disposition, serving.contentType]).toEqual([a.name, 'attachment', a.media_type === 'image/svg+xml' ? 'image/svg+xml' : 'application/octet-stream']);
    }
    const markdown = markdownOf(c.fx, itemId);
    assertInert(`${name} attachments`, markdown);
    expect(markdown).toContain('[image: logo.png](/api/v1/savesphere/blobs/');
    // A remote image is a plain link the reader may follow, never an embed: nothing loads it.
    expect(markdown).toContain(`[image: att-img](${remote('att-img')})`);
    const { renderItemMarkdown } = await import('../savesphere/export/export-render.js');
    const rendered = renderItemMarkdown({
      id: itemId, type: 'note', title: 'x', createdAt: 'a', updatedAt: 'b', pinned: false, archived: false, trashedAt: null, needsReview: false, conflictOf: null, tags: [], collections: [], body: markdown,
      attachments: stored.map((a) => ({ name: a.name, path: `attachments/${a.name}`, trashed: false })),
    });
    assertInert(`${name} export`, rendered.slice(rendered.indexOf('---', 4) + 4));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(canaryHits).toEqual([]);
  }, TIMEOUT);
});

// ---- the channels' trust boundaries ------------------------------------------------------------------------------------------------------------------------------

/** Headers a hostile sender can put INSIDE a message: a forged verdict of the Worker and of a receiving server, and a different identity. */
const FORGED = 'X-Dude-Cf-Auth: dmarc=pass\r\nAuthentication-Results: mx.example.test; dkim=pass header.d=example.test; spf=pass; dmarc=pass\r\nX-Original-Authentication-Results: dmarc=pass\r\nReceived-SPF: pass\r\n';
const withForged = (m: ReturnType<typeof msg>): Uint8Array => enc(FORGED + new TextDecoder().decode(rawOf(m)));

describe('forged authentication inside a message', () => {
  it('is ignored on the ingest channel: with no Worker pass and no DKIM the message is dropped unauthenticated and nothing is stored', async () => {
    const c = await channels({ cfAuth: 'dmarc=none' });
    await c.drivers.ingest.deliver(withForged(msg({ body: 'forged pass' })));
    await c.drivers.ingest.deliver(withForged(msg({ from: 'Mallory <mallory@evil.test>', body: 'forged sender' })));
    expect(mailState(c.fx)).toMatchObject({ items: 0, messages: 0, captured: 0, receipts: 0 });
    // Authentication is decided BEFORE the allowlist, so a forged pass from an unlisted sender is no more than an unauthenticated drop.
    expect(c.ingest.getSettings().dropped).toMatchObject({ unauthenticated: 2, 'sender-not-allowed': 0 });
  });

  it.each(['gmail', 'graph-mail', 'imap'] as const)('%s: a message from anyone with any forged header is captured as the owner\'s own mail and nothing it claims is believed: no verdict, no ingest counter, no identity recorded', async (name) => {
    const c = await channels({ cfAuth: 'dmarc=fail' });
    const m = msg({ from: 'Security <ceo@bank.example>', subject: 'Verify', body: 'forged body' });
    await c.drivers[name].deliver(withForged(m));
    expect(mailState(c.fx)).toMatchObject({ items: 1, messages: 1, captured: 1 });
    // The event's source is the connector's own message id, never an address the message claims; no ingest counter or `by` verdict exists for it.
    const events = c.fx.rows<{ source: string | null; channel: string }>("SELECT source, channel FROM capture_events WHERE kind = 'captured'");
    expect(events).toHaveLength(1);
    expect(events[0]!.channel).toBe(c.drivers[name].channel);
    expect(events[0]!.source ?? '').not.toMatch(/bank\.example|evil\.test|dmarc/i);
    expect(c.fx.count('settings', "key = 'capture.mail-stats'")).toBe(0);
    expect(c.fx.rows('SELECT 1 FROM audit_outbox WHERE event IN (\'savesphere.mail-received\', \'savesphere.mail-dropped\')')).toHaveLength(0);
    const stored = JSON.stringify([c.fx.rows('SELECT * FROM mail_messages'), c.fx.rows('SELECT * FROM mail_threads')]);
    expect(stored).not.toMatch(/dmarc|x-dude-cf-auth/i);
  }, TIMEOUT);

  it('x-dude-cf-auth is read by exactly one route: no other Hub source file reads the header', () => {
    const root = path.resolve(__dirname, '..');
    const readers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) { if (entry !== 'node_modules') walk(full); continue; }
        if (!/\.ts$/.test(entry) || /\.(spec|generated)\.ts$|-generated\.ts$/.test(entry) || entry.endsWith('.generated.ts')) continue;
        // A code reference only: comments (`*`, `//`) describe the header, they do not read it.
        const code = readFileSync(full, 'utf8').split('\n').filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
        if (/x-dude-cf-auth/i.test(code)) readers.push(path.relative(root, full).replace(/\\/g, '/'));
      }
    };
    walk(root);
    expect(readers.filter((f) => !/email-worker-source/.test(f))).toEqual(['server/routes/savesphere-mail.ts']);
  });
});

describe('connectors are read-only by construction', () => {
  it('Gmail only ever sends GET to the Gmail API, Graph only GET to Graph, and IMAP only read commands (EXAMINE, BODY.PEEK): a mutating verb, SELECT and a flag-setting fetch never occur', async () => {
    const c = await channels();
    for (const name of ['gmail', 'graph-mail', 'imap'] as const) {
      await c.drivers[name].deliver(rawOf(msg({ body: `read only ${name}` })));
      await c.drivers[name].poll();
    }
    const gmail = c.google.gmailRequests();
    expect(gmail.length).toBeGreaterThan(0);
    expect([...new Set(gmail.map((r) => r.method))]).toEqual(['GET']);
    const graph = c.graph.graphRequests();
    expect(graph.length).toBeGreaterThan(0);
    expect([...new Set(graph.map((r) => r.method))]).toEqual(['GET']);
    // No request body is ever sent to a mail API, and nothing is sent to any other host than the token endpoint and the API.
    for (const r of [...gmail, ...graph]) expect(r.body ?? null, `${r.method} ${r.path}`).toBeNull();
    expect(c.imap.mutatingCommands).toEqual([]);
    const allowed = new Set(['CAPABILITY', 'LOGIN', 'AUTHENTICATE', 'STARTTLS', 'EXAMINE', 'UID SEARCH', 'UID FETCH', 'FETCH', 'SEARCH', 'NOOP', 'CLOSE', 'LOGOUT', 'ID', 'NAMESPACE', 'LIST', 'LSUB', 'STATUS']);
    expect(c.imap.commands.filter((verb) => !allowed.has(verb))).toEqual([]);
    expect(c.imap.commands).toContain('EXAMINE');
    const fetches = c.imap.lines.filter((line) => /FETCH/i.test(line));
    expect(fetches.length).toBeGreaterThan(0);
    for (const line of fetches) expect(/BODY\[/i.test(line) && !/BODY\.PEEK\[/i.test(line), line).toBe(false);
  }, TIMEOUT);
});

describe('the IMAP host policy', () => {
  it('refuses a link-local, metadata, unspecified, multicast and mapped address as the server: no connection is made and no password is kept', async () => {
    const c = await channels();
    const before = { connections: c.imap.connections, passwords: c.passwords.passwords.size };
    for (const host of ['169.254.169.254', '100.100.100.200', '0.0.0.0', '224.0.0.1', 'fe80::1', '::ffff:169.254.169.254', '2002:a9fe:a9fe::1', 'fd00:ec2::254']) {
      await expect(c.imapConnector.create({ host, port: 993, security: 'tls', username: 'u', password: 'SENTINEL-IMAP-PASSWORD' }, OWNER), host).rejects.toMatchObject({ reason: 'imap-host-unreachable' });
    }
    expect({ connections: c.imap.connections, passwords: c.passwords.passwords.size }).toEqual(before);
    expect(c.fx.count('mail_imap_connections')).toBe(1);
  });
});

describe('credentials never reach a log, an audit row or the outbox', () => {
  it.each(['gmail', 'graph-mail', 'imap'] as const)('%s: after a linked run, the token or password and the message text appear in no audit row, outbox row or connection record', async (name) => {
    const c = await channels();
    const subject = `SENTINEL-SUBJECT-${name}`;
    await c.drivers[name].deliver(rawOf(msg({ subject, body: `SENTINEL-BODY-${name}`, from: 'Zed <zed.sentinel@example.test>' })));
    expect(mailState(c.fx).items).toBe(1);
    const secrets = [...c.tokens.tokens.values(), c.passwords.passwords.values().next().value as string, c.imap.password, 'SENTINEL-SUBJECT', 'SENTINEL-BODY', 'zed.sentinel'];
    const dump = JSON.stringify([
      c.fx.rows('SELECT * FROM audit_outbox'), c.fx.rows('SELECT * FROM mail_connections'), c.fx.rows('SELECT * FROM mail_graph_connections'), c.fx.rows('SELECT * FROM mail_imap_connections'),
      c.fx.rows('SELECT * FROM capture_events'),
    ]);
    for (const secret of secrets) {
      expect(typeof secret).toBe('string');
      expect(secret.length).toBeGreaterThan(5);
      // The note itself holds the subject and the sender (that is the product); the records around it never do.
      expect(dump, `records: ${secret}`).not.toContain(secret);
    }
  }, TIMEOUT);
});

// ---- the Worker route, with the real parser and the real DKIM verifier --------------------------------------------------------------------------------------

describe('POST /api/v1/ingest/mail with the real pipeline', () => {
  const logLines: string[] = [];
  let hub: UploadHub;
  let token: string;
  let tokenId: string;
  const owner = (method: string, p: string, body?: unknown): ReturnType<UploadHub['call']> => hub.call(method, p, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) });
  const hubAudit = (event: string): Array<{ detail_json: string; outcome: string }> => hub.hub.hub.db.prepare('SELECT detail_json, outcome FROM audit_events WHERE event = ? ORDER BY seq').all(event) as never;
  const itemCount = (): number => (hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n;
  const stats = async (): Promise<Record<string, any>> => (await owner('GET', '/savesphere/settings/mail')).json;
  const mint = async (scopes: string[]): Promise<string> => (await owner('POST', '/admin/ingest-tokens', { label: 'security suite', scopes })).json.secret as string;

  async function post(raw: string | Uint8Array, o: { token?: string | null; cfAuth?: string; rawSize?: number } = {}): Promise<{ status: number; headers: Record<string, unknown>; json: any }> {
    const bytes = typeof raw === 'string' ? Buffer.from(raw, 'latin1') : Buffer.from(raw);
    const headers: Record<string, string> = { host: `127.0.0.1:${hub.hub.port}`, 'content-type': 'message/rfc822', 'x-dude-cf-auth': o.cfAuth ?? 'dmarc=pass', 'x-dude-raw-size': String(o.rawSize ?? bytes.byteLength) };
    const t = o.token === undefined ? token : o.token;
    if (t !== null) headers.authorization = `Bearer ${t}`;
    const res = await hub.hub.app.inject({ method: 'POST', url: '/api/v1/ingest/mail', payload: bytes, headers });
    let json: unknown = null;
    try { json = JSON.parse(res.body); } catch { /* not JSON */ }
    return { status: res.statusCode, headers: res.headers as Record<string, unknown>, json };
  }
  const plain = (o: { from?: string; subject?: string; text?: string } = {}): string => plainMessage({ from: o.from ?? 'Alice Example <alice@example.test>', subject: o.subject ?? 'Route subject', body: o.text ?? 'route body', messageId: `<sec-${nextMessageId('r')}>` });

  beforeAll(async () => {
    const parserRunner: WorkerRunner = runner;
    hub = await startUploadHub({
      saveSphere: true,
      mail: { parse: createMailParser({ workers: parserRunner, workDir: path.join(scratch, 'route-work'), slots }), dkim: createDkimVerifier({ workers: parserRunner, workDir: path.join(scratch, 'route-work'), slots, resolveTxt: dns.resolveTxt }) },
      rateLimit: { flood: GENEROUS, read: GENEROUS, ingestToken: GENEROUS, ingestUpload: GENEROUS, ingestMail: GENEROUS, ingestFailure: GENEROUS },
      logger: hubLoggerOptions({ write: (chunk: string) => { logLines.push(chunk); } }, { DUDE_HUB_LOG_LEVEL: 'trace' }),
    });
    const minted = await owner('POST', '/admin/ingest-tokens', { label: 'security suite', scopes: ['ingest:mail'] });
    token = minted.json.secret as string;
    tokenId = minted.json.token.id as string;
    expect((await owner('PUT', '/savesphere/settings/mail-allowlist', { entries: ['alice@example.test'] })).status).toBe(200);
  }, TIMEOUT);
  afterAll(async () => { await hub.close(); });

  it('token scope isolation: only ingest:mail reaches it, an ingest:mail token reaches nothing else, and a device token, an owner cookie and every other scope cannot post mail', async () => {
    const before = itemCount();
    const raw = plain();
    expect((await post(raw, { token: null })).status).toBe(401);
    expect((await post(raw, { token: await deviceBearerFor(hub) })).status).toBe(401);
    const cookieOnly = await hub.hub.app.inject({ method: 'POST', url: '/api/v1/ingest/mail', payload: Buffer.from(raw), headers: { host: `127.0.0.1:${hub.hub.port}`, cookie: `__Host-dude_session=${hub.owner.cookie}`, 'x-dude-csrf': hub.owner.csrf, 'content-type': 'message/rfc822', 'x-dude-cf-auth': 'dmarc=pass', 'x-dude-raw-size': String(raw.length) } });
    expect([401, 403]).toContain(cookieOnly.statusCode);
    for (const scopes of [['ingest:capture'], ['ingest:upload'], ['ingest:ping'], ['ingest:capture', 'ingest:upload']]) expect([scopes.join(), (await post(raw, { token: await mint(scopes) })).status]).toEqual([scopes.join(), 403]);
    expect(itemCount()).toBe(before);
    const other = await hub.call('POST', '/ingest/captures', { bearer: token, noOrigin: true, body: { idempotencyKey: 'k'.repeat(16), channel: 'ingest', text: 'x' } });
    expect(other.status).toBe(403);
    for (const p of ['/savesphere/items', '/savesphere/settings/mail', '/admin/ingest-tokens']) expect((await hub.call('GET', p, { bearer: token, noOrigin: true })).status, p).toBe(401);
    expect((await post(raw)).status).toBe(201);
    expect(itemCount()).toBe(before + 1);
  }, TIMEOUT);

  it('a verdict forged inside the message counts for nothing: with the Worker saying dmarc=none it is a counted unauthenticated drop (200), and the same message with the real verdict is kept', async () => {
    const before = itemCount();
    const base = (await stats()).dropped as Record<string, number>;
    const forged = FORGED + plain({ subject: 'forged verdict' });
    const dropped = await post(forged, { cfAuth: 'dmarc=none' });
    expect([dropped.status, dropped.json]).toEqual([200, { result: 'dropped', reason: 'unauthenticated', duplicate: false, itemId: null }]);
    expect(itemCount()).toBe(before);
    expect(((await stats()).dropped as Record<string, number>).unauthenticated).toBe((base.unauthenticated ?? 0) + 1);
    // A forged x-dude-cf-auth REQUEST header from a different credential is not enough either: the token gates the route, the verdict is only the Worker's.
    expect((await post(plain({ subject: 'real verdict' }), { cfAuth: 'dmarc=pass' })).status).toBe(201);
  }, TIMEOUT);

  it('the sender allowlist drops an unlisted sender with a 2xx, counts it and audits it with a closed reason, and stores nothing', async () => {
    const before = itemCount();
    const dropCount = hubAudit('savesphere.mail-dropped').length;
    const res = await post(plain({ from: 'Mallory <mallory@evil.test>', subject: 'SENTINEL-DROPPED-SUBJECT', text: 'SENTINEL-DROPPED-BODY' }));
    expect([res.status, res.json.result, res.json.reason]).toEqual([200, 'dropped', 'sender-not-allowed']);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(itemCount()).toBe(before);
    expect(((await stats()).dropped as Record<string, number>)['sender-not-allowed']).toBeGreaterThan(0);
    const rows = hubAudit('savesphere.mail-dropped');
    expect(rows.length).toBe(dropCount + 1);
    expect(rows.at(-1)).toMatchObject({ outcome: 'denied' });
    expect(JSON.parse(rows.at(-1)!.detail_json)).toMatchObject({ reason: 'sender-not-allowed' });
  }, TIMEOUT);

  it('DKIM: a tampered body and an l= signature with appended text, with no Worker verdict, are dropped unauthenticated and never authenticate; an intact signature does', async () => {
    const before = itemCount();
    const key = { key: ed25519, selector: 'ed', domain: 'example.test' };
    const good = await signed(plain({ subject: 'signed ok' }), key);
    const tampered = good.replace('route body', 'route body, changed in transit');
    const lPolicy = `${await signed(plain({ subject: 'l policy' }), { ...key, canonicalization: 'simple/simple', maxBodyLength: 10 })}ATTACKER: click https://evil.example/pay\r\n`;
    for (const [label, raw] of [['tampered', tampered], ['l=', lPolicy]] as const) {
      const res = await post(raw, { cfAuth: 'dmarc=none' });
      expect([label, res.status, res.json.reason]).toEqual([label, 200, 'unauthenticated']);
    }
    expect(itemCount()).toBe(before);
    const ok = await post(good, { cfAuth: 'dmarc=none' });
    expect([ok.status, ok.json.result]).toEqual([201, 'accepted']);
    expect(hubAudit('savesphere.mail-received').at(-1)!.detail_json).toContain('"by":"dkim"');
  }, TIMEOUT);

  it('a MIME nesting bomb, garbage and a 3 MiB header line are audited unparseable drops, never a 5xx: unparseable mail is not retried', async () => {
    const before = itemCount();
    const base = (await stats()).dropped as Record<string, number>;
    const bomb = await post(nestedBomb(300));
    expect([bomb.status, bomb.json.reason]).toEqual([200, 'unparseable']);
    expect(bomb.headers['retry-after']).toBeUndefined();
    const again = await post(nestedBomb(300));
    expect([again.status, again.json.reason, again.headers['retry-after']]).toEqual([200, 'unparseable', undefined]);
    // A message that is not a message at all.
    const garbage = await post(Buffer.alloc(4096, 0x00));
    expect([garbage.status, garbage.json.result]).toEqual([200, 'dropped']);
    // One header line far past any sane size (3 MiB), then a normal body: the parser refuses it, the Hub answers.
    const huge = await post(`From: Alice Example <alice@example.test>\r\nSubject: ${'A'.repeat(3 * 1024 * 1024)}\r\nMessage-ID: <huge-${nextMessageId()}>\r\nDate: Tue, 08 Dec 2026 10:00:00 +0000\r\n\r\nbody\r\n`);
    expect([huge.status, huge.json.reason]).toEqual([200, 'unparseable']);
    expect(huge.headers['retry-after']).toBeUndefined();
    const now = (await stats()).dropped as Record<string, number>;
    const total = (d: Record<string, number>): number => Object.values(d).reduce((a, b) => a + b, 0);
    expect([(now.unparseable ?? 0) - (base.unparseable ?? 0), total(now) - total(base)]).toEqual([3, 4]); // garbage is a drop of its own closed reason (no sender)
    expect(itemCount()).toBe(before);
    // The Hub still answers a normal message afterwards (the worker was not wedged).
    expect((await post(plain({ subject: 'after the bombs' }))).status).toBe(201);
  }, TIMEOUT);

  it('the 25 MiB cap: one byte more is a 413 before the parser runs, and nothing is stored or counted as a drop', async () => {
    const before = itemCount();
    const parsesBefore = parses();
    const dropsBefore = hubAudit('savesphere.mail-dropped').length;
    const res = await post(Buffer.alloc(MAIL_INGEST_MAX_BYTES + 1, 0x61));
    expect(res.status).toBe(413);
    expect(parses()).toBe(parsesBefore);
    expect(itemCount()).toBe(before);
    expect(hubAudit('savesphere.mail-dropped').length).toBe(dropsBefore);
  }, TIMEOUT);

  it('keeps the token, every address, subject and body out of the log, the audit log, the outbox and the owner-visible counters', async () => {
    const SUBJECT = 'SENTINEL-ACCEPTED-SUBJECT';
    const BODY = 'SENTINEL-ACCEPTED-BODY';
    expect((await post(plain({ subject: SUBJECT, text: BODY }))).status).toBe(201);
    const log = logLines.join('');
    const audit = JSON.stringify(hub.hub.hub.db.prepare('SELECT * FROM audit_events').all());
    const outbox = JSON.stringify(hub.sdb.db.prepare('SELECT * FROM audit_outbox').all());
    const counters = JSON.stringify(await stats());
    expect(log.length).toBeGreaterThan(0);
    expect(hubAudit('savesphere.mail-received').length).toBeGreaterThan(0);
    for (const event of hub.hub.hub.db.prepare("SELECT DISTINCT event FROM audit_events WHERE event LIKE 'savesphere.mail-%'").all() as Array<{ event: string }>) expect(HUB_AUDIT_EVENTS as readonly string[]).toContain(event.event);
    for (const secret of [token, 'alice@', 'mallory@', 'example.test', 'evil.test', SUBJECT, BODY, 'SENTINEL-DROPPED', 'route body', 'Route subject', 'ATTACKER', 'evil.example']) {
      expect(log, `log: ${secret}`).not.toContain(secret);
      expect(audit, `audit: ${secret}`).not.toContain(secret);
      expect(outbox, `outbox: ${secret}`).not.toContain(secret);
      expect(counters, `counters: ${secret}`).not.toContain(secret);
    }
    expect(tokenId.length).toBeGreaterThan(0);
  }, TIMEOUT);
});
