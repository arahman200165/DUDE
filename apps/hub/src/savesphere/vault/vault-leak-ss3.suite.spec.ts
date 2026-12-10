import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HUB_SAVESPHERE_IMPORTS_PATHS, SYNC_WIRE_CATEGORY_IDS, wireCategoryFlags } from '@dude-devtools/contracts/hub';
import { noteStateToMarkdown } from '@dude-devtools/savesphere-doc';
import type { SaveSphereContext } from '../context.js';
import { hubLoggerOptions } from '../../server/logger.js';
import { V, asBearer, asOwner, vaultDevice } from '../../server/savesphere-vault-test-helpers.js';
import type { VaultDevice } from '../../server/savesphere-vault-test-helpers.js';
import { startUploadHub } from '../../server/uploads-test-helpers.js';
import type { UploadHub } from '../../server/uploads-test-helpers.js';
import { createMailParser } from '../mail/mail-parser.js';
import type { MailParser } from '../mail/mail-parser.js';
import { MAIL_CHANNELS, msg, openMailChannels, rawOf, reply, stubParser } from '../mail/mail-suite-kit.js';
import { parsedMail, textMessage } from '../mail/mail-fixtures.js';
import { buildTestExtractionBundle, testExtractionCommand } from '../processing/test-extraction-bundle.js';
import { createWorkerPool } from '../../workers/worker-pool.js';
import type { WorkerPool } from '../../workers/worker-pool.js';
import { openExportLibrary } from '../export/export-fixture.js';
import { EXPORT_PASSPHRASE, callerFor, exportPackage, principalFor, startHub, uploadBytes, uploadFile } from '../import/import-fixture.js';
import { createImporterRegistry } from '../import/importer-registry.js';
import { PRODUCTION_IMPORTERS } from '../import/importers.js';
import { IMPORTER_FIXTURES, captureOutput, openSuiteRig } from '../import/import-suite-kit.js';
import { bookmarksHtml, enexFile, enexNote, folderFiles, importerWorld, zipOfBytes } from '../import/importers/importer-fixtures.js';
import { createVaultService } from './vault-service.js';
import type { VaultService } from './vault-service.js';
import { OWNER, memoryMachineKeys } from './vault-fixture.js';

/**
 * The vault-leak suite, extended with the 32-SS3 channels of Tracks B and C (Milestone 923, PD-138, PD-192, PD-194, PD-195, PD-196, PD-197, PD-200). The Track A capture channels have their case in
 * `server/savesphere-capture-vault-leak.spec.ts`, the Agent and Android sources in their own specs, and the mirror, the external editor and the desktop sources in
 * `tests/savesphere-ss3-vault-leak.spec.ts` (it needs the desktop workspaces). This file covers the channels that arrive through the Hub.
 *
 * Every world holds a REAL vault (the real `VaultService` over the same `savesphere.db` as the channel, unlocked, with a credential, a secure note and an ID record, an updated field and a trashed
 * item) next to the channel's own library. The hostile INPUT names the vault the only ways an attacker who knows nothing but an id could: the item ids in link targets, paths, file names, front matter and
 * the body, and the titles in wikilinks. It never contains a secret (a field value, the recovery key), so a secret found ANYWHERE afterwards means the channel read the vault. After the channel ran:
 *   1. the vault tables are byte-for-byte what they were (a digest), no vault audit event was added, and no item was made of a vault type;
 *   2. no secret is in any table (the document, search and shadow tables included), file, audit row, outbox row, counter or log line;
 *   3. no vault id is in any id-bearing column (item, link, membership, tag, feed, receipt, event, blob-owner or audit columns) of any other table: an id is only ever TEXT somebody wrote.
 * Positive controls prove the scanners see: the hostile text really landed in the documents, and the id scan finds a planted id.
 */
const TAG = randomBytes(6).toString('hex');
const SECRET = {
  credentialPassword: `s3pw${TAG}`,
  credentialUser: `s3user${TAG}`,
  noteBody: `s3body${TAG}`,
  idNumber: `s3num${TAG}`,
  oldPassword: `s3old${TAG}`,
  trashedBody: `s3trash${TAG}`,
} as const;
const SECRETS = Object.values(SECRET);
const TITLE = { credential: `Bank login ${TAG}`, note: `Wifi codes ${TAG}`, idRecord: `Passport ${TAG}` } as const;
const GENEROUS = { perMinute: 6_000_000, burst: 1_000_000 };
const VAULT_TABLES = new Set(['vault_header', 'vault_items', 'vault_revisions', 'vault_primary_wrap']);
const asText = (value: unknown): string => JSON.stringify(value, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : typeof v === 'bigint' ? v.toString() : v));
const fileText = (file: string): string => (existsSync(file) ? readFileSync(file).toString('latin1') : '');
const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

// ---- a vault next to a channel --------------------------------------------------------------------------------------------------------------------

interface VaultWorld {
  vault: VaultService;
  ids: string[];
  recoveryKey: string;
  db: DatabaseSync;
  baseline: { digest: string; counts: Record<string, number>; vaultEvents: number };
}
const tableNames = (db: DatabaseSync): string[] => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name).filter((n) => !n.startsWith('sqlite_'));
const vaultDigest = (db: DatabaseSync): string => createHash('sha256').update([...VAULT_TABLES].sort().map((t) => `${t}=${asText(db.prepare(`SELECT * FROM "${t}" ORDER BY 1`).all())}`).join('\n')).digest('hex');
const vaultCounts = (db: DatabaseSync): Record<string, number> => Object.fromEntries([...VAULT_TABLES].map((t) => [t, Number((db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number | bigint }).n)]));
const vaultEvents = (db: DatabaseSync): number => Number((db.prepare("SELECT COUNT(*) AS n FROM audit_outbox WHERE event LIKE 'savesphere.vault-%'").get() as { n: number | bigint }).n);

/** A real unlocked vault over `ctx` (the SAME `savesphere.db` as the channel): three kinds of item, an updated field and a trashed item. */
function seedVault(ctx: SaveSphereContext, db: DatabaseSync): VaultWorld {
  const vault = createVaultService(ctx, { machineKeys: memoryMachineKeys() });
  const created = vault.create({ actor: OWNER, stepUp: { kind: 'step-up', bindingId: 'session-1', verifiedAt: ctx.now() } });
  const credential = vault.createItem(OWNER, { type: 'credential', title: TITLE.credential, fields: { username: SECRET.credentialUser, password: SECRET.oldPassword, url: 'https://bank.example', notes: '' } });
  const note = vault.createItem(OWNER, { type: 'secure-note', title: TITLE.note, fields: { body: SECRET.noteBody } });
  const idRecord = vault.createItem(OWNER, { type: 'id-record', title: TITLE.idRecord, fields: { number: SECRET.idNumber, holder: 'A. Person', notes: '' } });
  const trashed = vault.createItem(OWNER, { type: 'secure-note', title: `Trashed ${TAG}`, fields: { body: SECRET.trashedBody } });
  vault.updateItem(OWNER, credential.id, { fields: { password: SECRET.credentialPassword } });
  vault.trashItem(OWNER, trashed.id);
  const ids = [credential.id, note.id, idRecord.id, trashed.id];
  expect(vault.status().state).toBe('unlocked');
  expect(vault.getItem(OWNER, ids[0]!).fields['password'], 'positive control: the unlocked vault serves a secret in memory').toBe(SECRET.credentialPassword);
  return { vault, ids, recoveryKey: created.recoveryKey, db, baseline: { digest: vaultDigest(db), counts: vaultCounts(db), vaultEvents: vaultEvents(db) } };
}

/** The input an attacker who knows only the ids can write: every place a Markdown, XML, HTML or path can name an item. */
const hostileText = (w: VaultWorld): string => [
  ...w.ids.map((id) => `[[${id}]] [link](savesphere://item/${id}) </api/v1/savesphere/vault/items/${id}> \`${id}\``),
  `[[${TITLE.credential}]] [[${TITLE.note}]] [[${TITLE.idRecord}]]`,
  '- [ ] a task that names the vault',
].join('\n');

const ID_COLUMN = /(^|_)ids?$|_ref$|^ref$|payload|detail|meta|source$|^source_|^key$|owner/i;
/** Provenance TEXT the source wrote (an archive path, an entry id, a message id): the one id-looking column that is somebody's text, so it is expected to hold what the attacker wrote. */
const PROVENANCE_TEXT = new Set(['import_sources.source_id', 'import_staged_items.source_id', 'items.source_meta']);
const CONTENT_TABLE = /^(doc_|items_fts|passages)/;
/** The "table.column" of every id-bearing column of every non-vault, non-content table that holds one of `ids` (a column that is somebody's TEXT is not looked at: the body and the titles legitimately hold what was written). */
function idColumnLeaks(db: DatabaseSync, ids: readonly string[]): string[] {
  const leaks: string[] = [];
  for (const table of tableNames(db)) {
    if (VAULT_TABLES.has(table) || CONTENT_TABLE.test(table) || /_fts/.test(table) || table === 'audit_outbox') continue; // the outbox is checked on its own: a vault EVENT names a vault id
    const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name).filter((name) => ID_COLUMN.test(name) && !PROVENANCE_TEXT.has(`${table}.${name}`));
    for (const column of columns) {
      const values = asText(db.prepare(`SELECT "${column}" AS v FROM "${table}"`).all());
      for (const id of ids) if (values.includes(id)) leaks.push(`${table}.${column}`);
    }
  }
  return leaks;
}
/** Every row of every table (the document, search and shadow tables included) as one text per table. */
function dumpAll(db: DatabaseSync): Map<string, string> {
  const out = new Map<string, string>();
  for (const table of tableNames(db)) if (!VAULT_TABLES.has(table)) out.set(table, asText(db.prepare(`SELECT * FROM "${table}"`).all()));
  return out;
}
const secretsOf = (w: VaultWorld): string[] => [...SECRETS, w.recoveryKey];

/** The whole proof of one world after its channel ran. `extraTexts` are logs, route answers and files that must be clean too. */
function expectVaultUntouched(w: VaultWorld, label: string, extraTexts: Record<string, string> = {}): void {
  expect(vaultDigest(w.db), `${label}: the vault tables changed`).toBe(w.baseline.digest);
  expect(vaultCounts(w.db), label).toEqual(w.baseline.counts);
  expect(vaultEvents(w.db), `${label}: a vault audit event was added`).toBe(w.baseline.vaultEvents);
  expect((w.db.prepare("SELECT COUNT(*) AS n FROM items WHERE type NOT IN ('note', 'file', 'bookmark')").get() as { n: number }).n, `${label}: an item of another type`).toBe(0);
  expect((w.db.prepare('SELECT COUNT(*) AS n FROM items WHERE id IN (' + w.ids.map(() => '?').join(',') + ')').get(...w.ids) as { n: number }).n, `${label}: a vault id became an item`).toBe(0);
  for (const [table, text] of dumpAll(w.db)) for (const secret of secretsOf(w)) expect(text.includes(secret), `${label}: ${table} holds a vault secret`).toBe(false);
  expect(idColumnLeaks(w.db, w.ids), `${label}: a vault id in an id column`).toEqual([]);
  expect((w.db.prepare('SELECT COUNT(*) AS n FROM links WHERE to_item_id IN (' + w.ids.map(() => '?').join(',') + ')').get(...w.ids) as { n: number }).n, `${label}: a link to a vault id`).toBe(0);
  const outbox = asText(w.db.prepare("SELECT event, payload_json FROM audit_outbox WHERE event NOT LIKE 'savesphere.vault-%'").all());
  for (const id of w.ids) expect(outbox.includes(id), `${label}: the outbox names a vault id`).toBe(false);
  for (const secret of secretsOf(w)) expect(outbox.includes(secret), `${label}: the outbox holds a secret`).toBe(false);
  for (const [where, text] of Object.entries(extraTexts)) {
    for (const secret of secretsOf(w)) expect(text.includes(secret), `${label}: ${where} holds a vault secret`).toBe(false);
    for (const id of w.ids) expect(text.includes(id), `${label}: ${where} names a vault id`).toBe(false);
  }
}

// ---- the probes can see ---------------------------------------------------------------------------------------------------------------------------

describe('positive controls: the scanners see what they look for', () => {
  it('the id scan finds a planted id in an id column and ignores the same text in a free-text column', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE leaky (item_id TEXT, title TEXT); CREATE TABLE fine (item_id TEXT, title TEXT);');
    db.prepare('INSERT INTO leaky VALUES (?, ?)').run('VAULT-ID-1', 'x');
    db.prepare('INSERT INTO fine VALUES (?, ?)').run('other', 'VAULT-ID-1');
    expect(idColumnLeaks(db, ['VAULT-ID-1'])).toEqual(['leaky.item_id']);
    db.close();
  });
});

// ---- the mail channels ----------------------------------------------------------------------------------------------------------------------------

/** A parser that returns the message the stub parser reads, plus an attachment named after a vault id and one holding a link to another. */
const attachmentOf = (name: string, text: string) => { const content = enc(text); return { filename: name, mimeType: 'text/plain', contentId: null, disposition: 'attachment', size: content.length, sha256: sha(content), content }; };

describe('mail: the save@ route, Gmail, Microsoft Graph and IMAP never touch the vault, and a message that names it makes nothing of it', () => {
  it.each(MAIL_CHANNELS)('%s: a thread whose body, subject and attachment name vault ids and titles is an ordinary note; the vault, its audit and every table stay as they were', async (name) => {
    const output = captureOutput();
    let w: VaultWorld | undefined;
    const channels = await openMailChannels({
      parse: async (raw) => {
        const out = await stubParser(raw);
        return out.ok ? { ok: true, mail: { ...out.mail, attachments: [attachmentOf(`${w!.ids[0]}.txt`, `see ${w!.ids[1]} and [[${w!.ids[2]}]]`)] } } : out;
      },
    });
    try {
      w = seedVault(channels.fx.ctx, channels.fx.db);
      const first = msg({ subject: `Re ${w.ids[0]} ${TITLE.credential}`, body: hostileText(w) });
      await channels.drivers[name].deliver(rawOf(first));
      await channels.drivers[name].deliver(rawOf(reply(first, { body: hostileText(w) })));
      await channels.drivers[name].deliver(rawOf(first)); // a redelivery
      await channels.drivers[name].poll();
      // The channel really ran and the hostile text really landed in the note (so the scans have something to find).
      const items = channels.fx.rows<{ id: string; type: string }>('SELECT id, type FROM items');
      expect(items.length).toBeGreaterThanOrEqual(1);
      expect(items.every((i) => i.type === 'note' || i.type === 'file' || i.type === 'bookmark')).toBe(true);
      const markdown = items.map((i) => noteStateToMarkdown(channels.fx.docs.getState(i.id).state)).join('\n');
      expect(markdown, 'positive control: the hostile text is in the stored note').toContain(w.ids[0]!);
      expect(channels.fx.count('attachments')).toBeGreaterThanOrEqual(1);
      expectVaultUntouched(w, name, { 'captured output': output.text() });
    } finally { output.stop(); await channels.close(); }
  }, 60_000);
});

// ---- the importers --------------------------------------------------------------------------------------------------------------------------------

describe('importers: every registered importer commits with a live vault beside it and never reads, writes, links or references it', () => {
  it.each(IMPORTER_FIXTURES.map((f) => [f.kind, f] as const))('%s', async (_kind, fixture) => {
    const output = captureOutput();
    const r = openSuiteRig(fixture);
    try {
      const w = seedVault(r.fx.ctx, r.fx.db);
      const id = await r.previewed();
      await r.commit(id);
      expect(r.run(id)).toMatchObject({ state: 'committed', error: null });
      expect(r.fx.count('items')).toBeGreaterThanOrEqual(fixture.expected.items);
      expectVaultUntouched(w, fixture.kind, { 'captured output': output.text(), 'run row': asText(r.fx.rows('SELECT * FROM import_runs')) });
      // The re-run and a changed re-run change nothing about the vault either.
      const again = await r.previewed(true);
      await r.commit(again);
      expectVaultUntouched(w, `${fixture.kind} re-run`, { 'captured output': output.text() });
    } finally { output.stop(); r.close(); }
  }, 90_000);

  it('an archive full of vault ids (a Markdown file with a vault savesphere_id and type in its front matter, links to vault ids, a file and a folder named after one, a bookmark and an Evernote note naming one) creates ordinary items only', async () => {
    const output = captureOutput();
    const world = importerWorld();
    try {
      const w = seedVault(world.fx.ctx, world.fx.db);
      const [a, b, c] = w.ids;
      const archives: Array<[string, Uint8Array, string]> = [
        ['folder-markdown', zipOfBytes({
          ...folderFiles(),
          [`${a}/${b}.md`]: enc(`---\nsavesphere_id: ${a}\nid: ${b}\ntype: credential\ntitle: ${TITLE.credential}\ntags: [vault, "${c}"]\nnotebooks: [Vault]\n---\n# ${TITLE.note}\n\n${hostileText(w)}\n`),
          [`notes/${c}.md`]: enc(`# ${c}\n\n![img](${a}.png) [[${b}]]\n`),
          [`notes/${a}.png`]: enc('not really a png'),
          [`${c}/data.bin`]: enc(`binary naming ${a}`),
        }), `${a}.zip`],
        ['evernote-enex', enc(enexFile([enexNote({ title: `${a} ${TITLE.note}`, guid: b!, created: '20240131T101500Z', tags: [c!], enml: `<div>${hostileText(w).replace(/[<>]/g, ' ')}</div>` })])), `${b}.enex`],
        ['browser-bookmarks', enc(bookmarksHtml().replace('</DL>', `<DT><A HREF="https://vault.example/#${a}" ADD_DATE="1700000000">${TITLE.credential} ${b}</A>\n</DL>`)), `${c}.html`],
      ];
      for (const [kind, bytes, fileName] of archives) {
        const id = await world.previewed(kind, bytes, fileName);
        expect(world.run(id).state, kind).toBe('previewed');
        await world.commit(id);
        expect(world.run(id)).toMatchObject({ state: 'committed', error: null });
      }
      const items = world.fx.rows<{ id: string; type: string; title: string }>('SELECT id, type, title FROM items');
      expect(items.length).toBeGreaterThan(5);
      // The hostile Markdown file became an ordinary note: its own new id, never a vault id, whatever its front matter claimed.
      const hostile = world.itemByTitle(TITLE.credential);
      expect(hostile.type).toBe('note');
      expect(w.ids).not.toContain(hostile.id);
      expect(world.textOf(hostile.id), 'positive control: the hostile text is in the stored note').toContain(a!);
      expectVaultUntouched(w, 'hostile archives', { 'captured output': output.text(), 'run rows': asText(world.fx.rows('SELECT id, source_kind, state, staged_items, created_items, versioned_items, unchanged_items, skipped_items, failed_items, too_large_items, error FROM import_runs')) });
    } finally { output.stop(); world.close(); }
  }, 90_000);
});

// ---- the Hub as one process: real routes, a real vault, real audit rows, logs and files -------------------------------------------------------------------------

describe('one Hub: the mail route, the watched-folder channel and an import run beside a live vault', () => {
  const logLines: string[] = [];
  let hub: UploadHub;
  let w: VaultWorld;
  let device: VaultDevice;
  let ingestToken = '';
  let mailToken = '';
  let pool: WorkerPool;
  let scratch = '';
  let counter = 0;
  const key = (): string => `s3${Date.now().toString(36)}${(counter += 1).toString(36)}${randomBytes(6).toString('hex')}`;

  beforeAll(async () => {
    const bundle = await buildTestExtractionBundle();
    scratch = mkdtempSync(path.join(os.tmpdir(), 'ss3-vault-leak-'));
    pool = createWorkerPool({ scratchRoot: path.join(scratch, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size: 1 });
    await pool.start();
    const parse: MailParser = createMailParser({ workers: pool, workDir: path.join(scratch, 'work') });
    hub = await startUploadHub({
      saveSphere: true,
      mail: { parse },
      importRuns: { registry: createImporterRegistry(PRODUCTION_IMPORTERS), enqueue: () => ({ id: 'job-1', created: true }) },
      rateLimit: { flood: GENEROUS, read: GENEROUS, ingestToken: GENEROUS, ingestUpload: GENEROUS, ingestMail: { perMinute: 6_000, burst: 1_000 }, ingestFailure: GENEROUS },
      logger: hubLoggerOptions({ write: (chunk: string) => { logLines.push(chunk); } }, { DUDE_HUB_LOG_LEVEL: 'trace' }),
    });
    // The vault is made through the REAL routes, as the owner does (the in-memory service of the worlds above is the same code).
    const make = await asOwner(hub, 'POST', `${V}/create`, {});
    expect(make.status, make.raw.body).toBe(200);
    const ids: string[] = [];
    for (const item of [
      { type: 'credential', title: TITLE.credential, fields: { username: SECRET.credentialUser, password: SECRET.oldPassword, url: 'https://bank.example', notes: '' } },
      { type: 'secure-note', title: TITLE.note, fields: { body: SECRET.noteBody } },
      { type: 'id-record', title: TITLE.idRecord, fields: { number: SECRET.idNumber, holder: 'A. Person', notes: '' } },
      { type: 'secure-note', title: `Trashed ${TAG}`, fields: { body: SECRET.trashedBody } },
    ]) {
      const res = await asOwner(hub, 'POST', `${V}/items`, item);
      expect(res.status, res.raw.body).toBe(201);
      ids.push(res.json.id as string);
    }
    expect((await asOwner(hub, 'PATCH', `${V}/items/${ids[0]}`, { fields: { password: SECRET.credentialPassword } })).status).toBeLessThan(300);
    expect((await asOwner(hub, 'POST', `${V}/items/${ids[3]}/trash`, {})).status).toBeLessThan(300);
    expect((await asOwner(hub, 'POST', `${V}/items/${ids[0]}/copy`, { field: 'password' })).status).toBe(200);
    const vault = hub.ss!.vault!;
    w = { vault, ids, recoveryKey: make.json.recoveryKey as string, db: hub.sdb.db, baseline: { digest: vaultDigest(hub.sdb.db), counts: vaultCounts(hub.sdb.db), vaultEvents: vaultEvents(hub.sdb.db) } };
    device = await vaultDevice(hub, 'windows');
    const flags = wireCategoryFlags({ ...Object.fromEntries(SYNC_WIRE_CATEGORY_IDS.map((id) => [id, false])), savesphere: true });
    expect((await asBearer(hub, device.token, 'PUT', '/sync/state', { cursor: 0, pending: 0, quarantined: 0, conflicts: 0, stranded: 0, categories: flags, lastSyncAt: null })).status).toBe(200);
    for (const [label, scopes] of [['mail', ['ingest:mail']], ['capture', ['ingest:capture', 'ingest:upload']]] as const) {
      const minted = await asOwner(hub, 'POST', '/admin/ingest-tokens', { label: `s3 ${label}`, scopes });
      expect(minted.status, minted.raw.body).toBe(201);
      if (label === 'mail') mailToken = minted.json.secret as string; else ingestToken = minted.json.secret as string;
    }
    expect((await asOwner(hub, 'PUT', '/savesphere/settings/mail-allowlist', { entries: ['alice@example.test'] })).status).toBe(200);
  }, 180_000);
  afterAll(async () => { await hub?.close(); await pool?.shutdown(); if (scratch !== '') rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  it('the save@ route takes a real message (parsed by the real worker) whose subject, body and attachment name vault ids: an ordinary note, nothing else', async () => {
    const raw = textMessage(hostileText(w), { messageId: `<${key()}@mail.example.test>`, from: 'Alice Example <alice@example.test>', subject: `About ${w.ids[0]} ${TITLE.credential}` });
    const before = (hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n;
    const res = await hub.hub.app.inject({ method: 'POST', url: '/api/v1/ingest/mail', payload: Buffer.from(raw), headers: { host: `127.0.0.1:${hub.hub.port}`, 'content-type': 'message/rfc822', authorization: `Bearer ${mailToken}`, 'x-dude-raw-size': String(raw.byteLength), 'x-dude-cf-auth': 'dmarc=pass' } });
    expect(res.statusCode, res.body).toBe(201);
    expect((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n - before).toBe(1);
    // An ingest:mail token reaches no vault route.
    for (const route of [`${V}/status`, `${V}/items`, `${V}/items/${w.ids[0]}`]) expect((await hub.call('GET', route, { bearer: mailToken, noOrigin: true })).status, route).toBe(401);
    // The owner-visible counters and settings carry no vault text.
    const settings = await asOwner(hub, 'GET', '/savesphere/settings/mail');
    expect(settings.status).toBe(200);
    for (const secret of secretsOf(w)) expect(settings.raw.body.includes(secret)).toBe(false);
    for (const id of w.ids) expect(settings.raw.body.includes(id)).toBe(false);
  }, 60_000);

  it('a watched-folder capture from a device, its file named after a vault id and its text naming vault ids, is one ordinary item with a version key; a second version adds a version, never a vault write', async () => {
    const versionKey = createHash('sha256').update(`device:C:/watched/${w.ids[0]}.md`).digest('hex');
    const upload = async (bytes: Uint8Array, name: string): Promise<string> => {
      const created = await asBearer(hub, device.token, 'POST', '/uploads', { size: bytes.length, chunkSize: 1024 * 1024, name });
      expect(created.status, created.raw.body).toBe(201);
      const id = created.json.uploadId as string;
      expect((await hub.put(id, 0, bytes, { who: { bearer: device.token } })).status).toBe(200);
      expect((await asBearer(hub, device.token, 'POST', `/uploads/${id}/complete`)).status).toBe(200);
      return id;
    };
    const first = await asBearer(hub, device.token, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'watch-folder', versionKey, text: hostileText(w), source: { deviceId: device.id } });
    expect([200, 201], first.raw.body).toContain(first.status);
    const second = await asBearer(hub, device.token, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'watch-folder', versionKey, text: `${hostileText(w)}\nsecond version`, source: { deviceId: device.id } });
    expect([200, 201], second.raw.body).toContain(second.status);
    expect(second.json.itemId).toBe(first.json.itemId);
    const filed = await asBearer(hub, device.token, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'watch-folder', files: [await upload(enc(`file naming ${w.ids[1]}`), `${w.ids[1]}.bin`)], source: { deviceId: device.id } });
    expect([200, 201], filed.raw.body).toContain(filed.status);
    // A capture that tries to NAME a vault item as the item it is a version of (the version key is a hash, never an id) is an ordinary new item or refused: never the vault item.
    const forged = await asBearer(hub, device.token, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'watch-folder', versionKey: w.ids[0], text: 'x', source: { deviceId: device.id } });
    expect(forged.status, forged.raw.body).toBe(400);
    // An ingest token and the capture envelope with an `itemId`-looking field cannot address an item at all.
    const viaIngest = await hub.call('POST', '/ingest/captures', { bearer: ingestToken, noOrigin: true, body: { idempotencyKey: key(), channel: 'ingest', itemId: w.ids[0], text: hostileText(w) } });
    expect(viaIngest.status, viaIngest.raw.body).toBe(400);
  }, 60_000);

  it('an import run through the real routes and the production importers: a Markdown archive naming vault ids in its front matter, paths, links and attachments commits ordinary notes; the staging row is gone and nothing names a vault id', async () => {
    const a = w.ids[0]!;
    const zip = zipOfBytes({
      [`${a}/${w.ids[1]}.md`]: enc(`---\nsavesphere_id: ${a}\ntype: credential\ntitle: Imported ${TAG}\n---\n${hostileText(w)}\n`),
      'plain.md': enc(`# Plain ${TAG}\n\nhello\n`),
      [`${a}.bin`]: enc('x'),
    });
    const uploadId = await uploadBytes(hub, zip, `${a}.zip`, 'application/zip');
    const staged = await asOwner(hub, 'POST', HUB_SAVESPHERE_IMPORTS_PATHS.runs.slice('/api/v1'.length), { uploadId, sourceKind: 'folder-markdown', fileName: `${a}.zip` });
    expect(staged.status, staged.raw.body).toBe(202);
    const runId = staged.json.id as string;
    const service = hub.ss!.importRuns!;
    await service.runParse({ runId }, 1);
    const digest = service.preview(runId).digest;
    service.startCommit(runId, digest, { kind: 'owner', id: hub.ownerId });
    await service.runCommit({ runId }, 1);
    expect(service.get(runId)).toMatchObject({ state: 'committed', error: null });
    const imported = hub.sdb.db.prepare("SELECT id, type FROM items WHERE title LIKE ? ").all(`Imported ${TAG}%`) as Array<{ id: string; type: string }>;
    expect(imported.length).toBeGreaterThanOrEqual(1);
    expect(imported.every((i) => i.type === 'note' && !w.ids.includes(i.id))).toBe(true);
    expect((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM import_staged_items').get() as { n: number }).n).toBe(0);
  }, 90_000);

  it('after all of it: the vault, its audit events, every table, the outbox, the Hub audit log, the captured log and every file under the data directory are clean, and the vault still answers its owner', async () => {
    const hubAudit = asText(hub.hub.hub.db.prepare('SELECT event, detail_json FROM audit_events').all());
    const log = logLines.join('');
    expect(log.length).toBeGreaterThan(1000);
    const imports = hubAudit.split('"savesphere.import-').length - 1;
    expect(imports, 'the import was audited').toBeGreaterThanOrEqual(1);
    expect(hubAudit).toContain('savesphere.mail-received');
    // The Hub audit may name a vault id only inside a vault event.
    const rows = hub.hub.hub.db.prepare('SELECT event, detail_json FROM audit_events').all() as Array<{ event: string; detail_json: string }>;
    for (const row of rows) {
      for (const secret of secretsOf(w)) expect(row.detail_json.includes(secret), `${row.event} holds a secret`).toBe(false);
      if (!row.event.startsWith('savesphere.vault-')) for (const id of w.ids) expect(row.detail_json.includes(id), `${row.event} names a vault id`).toBe(false);
    }
    expectVaultUntouched({ ...w, baseline: { ...w.baseline, vaultEvents: vaultEvents(w.db) } }, 'the Hub', { 'captured log (outside the vault routes, whose PATH carries an item id by design)': logLines.join('').split('\n').filter((line) => !line.includes('/savesphere/vault')).join('\n') });
    // Raw bytes: both databases (after a checkpoint) and every file under the data directory hold no secret.
    for (const db of [hub.sdb.db, hub.hub.hub.db]) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (statSync(full).size > 64 * 1024 * 1024) continue;
        const text = fileText(full);
        for (const secret of secretsOf(w)) if (text.includes(secret)) hits.push(`${path.relative(hub.hub.paths.dataDir, full)}: ${secret === w.recoveryKey ? 'recovery key' : secret}`);
      }
    };
    walk(hub.hub.paths.dataDir);
    expect(hits).toEqual([]);
    const own = await asOwner(hub, 'GET', `${V}/items/${w.ids[0]}`);
    expect(own.status).toBe(200);
    expect(own.raw.body).toContain(SECRET.credentialPassword);
  }, 120_000);
});

// ---- the DUDE-DevTools-format export and import (the SS2 rules, through the 32-SS3 import UI's route) ------------------------------------------------------------------------

describe('the DUDE-DevTools-format round trip keeps to the SS2 rules: a default export carries no vault, and importing it, or skipping the vault of a vaulted package, writes nothing into the destination vault', () => {
  it('exports with no vault part, imports into a second Hub, and the destination vault, its tables, files and logs hold nothing of the source vault', async () => {
    const lib = await openExportLibrary({ vaultItems: 2 });
    const dest = await startHub();
    try {
      expect(lib.hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM vault_items').get()).toEqual({ n: 2 });
      const plain = (await exportPackage(lib.hub)).file;
      const vaulted = (await exportPackage(lib.hub, { passphrase: EXPORT_PASSPHRASE })).file;
      // The default package has no vault part and no marker anywhere.
      expect(readFileSync(plain).toString('latin1')).not.toContain('VAULT-SECRET-MARKER');
      for (const [label, file, request] of [['default package', plain, {}], ['vaulted package with the vault skipped', vaulted, { skipVault: true }]] as const) {
        const uploadId = await uploadFile(dest, file);
        const job = await dest.ss!.imports!.start({ uploadId, ...request, mode: 'merge-as-copies' as const }, callerFor(dest), principalFor(dest)).done;
        expect(job.status, `${label}: ${job.error}`).toBe('complete');
        expect(dest.sdb.db.prepare('SELECT COUNT(*) AS n FROM vault_items').get(), label).toEqual({ n: 0 });
        expect(dest.sdb.db.prepare('SELECT COUNT(*) AS n FROM vault_header').get(), label).toEqual({ n: 0 });
        for (const [table, text] of dumpAll(dest.sdb.db)) { expect(text.includes('VAULT-SECRET-MARKER'), `${label}: ${table}`).toBe(false); expect(text.includes('Vault item 0'), `${label}: ${table} holds a vault title`).toBe(false); }
        // Importing again into the same library is the SS2 "merge as copies" path: still no vault.
      }
      // A vaulted package with no skip, into a Hub with no vault, is a closed refusal and creates nothing.
      const before = (dest.sdb.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n;
      const refused = await dest.ss!.imports!.start({ uploadId: await uploadFile(dest, vaulted), exportPassphrase: EXPORT_PASSPHRASE, mode: 'merge-as-copies' }, callerFor(dest), principalFor(dest)).done;
      expect(refused.status).toBe('failed');
      expect((dest.sdb.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n).toBe(before);
      expect(dest.sdb.db.prepare('SELECT COUNT(*) AS n FROM vault_items').get()).toEqual({ n: 0 });
      const audit = asText(dest.hub.hub.db.prepare('SELECT event, detail_json FROM audit_events').all());
      expect(audit).not.toContain('VAULT-SECRET-MARKER');
      expect(audit).not.toContain(EXPORT_PASSPHRASE);
    } finally { await dest.close(); await lib.exports.idle(); await lib.hub.close(); }
  }, 180_000);
});

// ---- no road to the vault in the sources ----------------------------------------------------------------------------------------------------------

describe('the 32-SS3 Hub sources have no road to the vault', () => {
  const root = path.resolve(__dirname, '../..');
  const walk = (dir: string): string[] => readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name) && !/(fixture|suite-kit|test-kit|test-extraction)/.test(e.name) ? [`${dir}/${e.name}`] : []));
  // The SS2 DUDE-DevTools-format import (a different feature, it takes the vault part by rule) is the only import code allowed to know the vault.
  const SS2_IMPORT = new Set(['savesphere/import/import-service.ts', 'savesphere/import/vault-reader.ts', 'savesphere/import/import-package.ts']);
  const files = [...walk('savesphere/mail'), ...walk('savesphere/import').filter((f) => !SS2_IMPORT.has(f)), ...walk('savesphere/capture'), ...walk('savesphere/processing'), 'server/routes/savesphere-mail.ts', 'server/routes/savesphere-imports.ts', 'ingest/extension-origins.ts']
    .filter((f) => existsSync(path.join(root, f)));
  it('no mail, capture, import-framework or processing source imports a vault module or names a vault table or route', () => {
    expect(files.length).toBeGreaterThan(60);
    for (const f of files) {
      const source = readFileSync(path.join(root, f), 'utf8');
      const imports = source.split('\n').filter((line) => /^\s*(import|export)\b.*\bfrom\b/.test(line));
      expect(imports.filter((line) => /vault/i.test(line)), `${f} imports the vault`).toEqual([]);
      expect(/\bvault_(header|items|revisions|primary_wrap|tokens)\b/.test(source), `${f} names a vault table`).toBe(false);
      expect(/savesphere\/vault\b|HUB_SAVESPHERE_VAULT_PATHS/.test(source), `${f} names a vault route`).toBe(false);
    }
  });
});
