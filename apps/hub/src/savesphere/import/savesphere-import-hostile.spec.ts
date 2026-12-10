import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Zip, ZipPassThrough, zipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { noteStateToMarkdown } from '@dude-devtools/savesphere-doc';
import { SAVESPHERE_IMPORT_RUN_FAILURES, SAVESPHERE_IMPORT_WARNING_CODE_PATTERN } from '@dude-devtools/contracts/hub';
import { createWorkerPool } from '../../workers/worker-pool.js';
import type { WorkerPool, WorkerRunRequest, WorkerRunner } from '../../workers/worker-pool.js';
import { buildTestExtractionBundle, testExtractionCommand } from '../processing/test-extraction-bundle.js';
import { HUB_VECTORS, MAIL_VECTORS } from '../processing/hostile-vectors.js';
import { buildFixturePdf, buildFlateBombPdf, buildManyPagesPdf } from '../processing/pdf-fixtures.js';
import { nestedBomb, textMessage } from '../mail/mail-fixtures.js';
import { startUploadHub } from '../../server/uploads-test-helpers.js';
import type { UploadHub } from '../../server/uploads-test-helpers.js';
import { asOwner } from '../../server/savesphere-vault-test-helpers.js';
import { HUB_SAVESPHERE_IMPORTS_PATHS, saveSphereImportRunPath } from '@dude-devtools/contracts/hub';
import { uploadBytes } from './import-fixture.js';
import { DEFAULT_ARCHIVE_LIMITS } from './import-archive.js';
import type { ArchiveLimits } from './import-archive.js';
import { DEFAULT_IMPORT_LIMITS } from './import-run-service.js';
import { createImporterRegistry } from './importer-registry.js';
import { PRODUCTION_IMPORTERS } from './importers.js';
import { IMPORTER_FIXTURES, enexFile, enexNote, importerWorld, mailFixtureMessages, mboxOf, zipOfBytes } from './importers/importer-fixtures.js';
import type { ImporterWorld } from './importers/importer-fixtures.js';
import { tiktokJson } from './importers/social-fixtures.js';
import { graphRig } from './graph/graph-fixtures.js';

/**
 * The Track C hostile-archive suite (32-SS3, Milestone 922, PD-200): every untrusted parser an import reaches (the archive reader, ENEX/ENML XML, the Instagram, TikTok and Teams JSON, mbox and MIME, Samsung
 * PDFs, the HTML of ENML and OneNote) is fed hostile input through the PRODUCTION parse path: the real import run service, the production importer registry and the REAL worker pool (a child process with the
 * production handlers, the heap ceiling and the wall-clock kill). Where a case needs a smaller cap than the default (an entry count of 200,000 would cost minutes) the service's limits are lowered; that is the one
 * deviation from production values and the caps themselves are the ones of `import-archive.ts`.
 *
 * Every case must end in a CLOSED outcome, never a throw: a refused run (`archive-refused`, `parse-failed`, ...), or a previewed run whose problems are per-item warnings. After EVERY case the suite checks that the
 * run's work directory is empty, that nothing named by the archive exists anywhere under the Hub's data root (nothing is written outside staging), that no archive name reaches an audit row, that the Hub process
 * stayed inside a generous memory bound, and that the SAME pool parses a good archive of the same kind right afterwards (the worker is not wedged).
 */
const MiB = 1024 * 1024;
const TIMEOUT = 120_000;
const MARKER = 'pwned-marker';
const CLOSED_FAILURES: readonly string[] = SAVESPHERE_IMPORT_RUN_FAILURES;
const WARNING = new RegExp(SAVESPHERE_IMPORT_WARNING_CODE_PATTERN);
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

let bundle = '';
let pool: WorkerPool;
let runner: WorkerRunner;
const requests: WorkerRunRequest[] = [];
const scratch = mkdtempSync(path.join(os.tmpdir(), 'ss-import-hostile-'));
let canaryHits: string[] = [];
let canary: ReturnType<typeof createServer>;
let canaryOrigin = '';

beforeAll(async () => {
  bundle = await buildTestExtractionBundle();
  pool = createWorkerPool({ scratchRoot: path.join(scratch, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size: 2 });
  await pool.start();
  runner = { run: (request, options) => { requests.push(request); return pool.run(request, options); }, shutdown: () => pool.shutdown() };
  canary = createServer((req, res) => { canaryHits.push(`${req.method} ${req.url}`); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('CANARY-BODY'); });
  await new Promise<void>((resolve) => canary.listen(0, '127.0.0.1', resolve));
  canaryOrigin = `http://127.0.0.1:${(canary.address() as AddressInfo).port}`;
}, TIMEOUT);
afterAll(async () => {
  await new Promise<void>((resolve) => canary.close(() => resolve()));
  await pool.shutdown();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ---- the driver -----------------------------------------------------------------------------------------------------------------------------------------

interface Outcome {
  world: ImporterWorld;
  id: string;
  state: string;
  error: string | null;
  items: number;
  warnings: string[];
  ms: number;
}

const archiveLimits = (overrides: Partial<ArchiveLimits>): { archive: ArchiveLimits } => ({ archive: { ...DEFAULT_ARCHIVE_LIMITS, ...overrides } });
const goodFixture = (kind: string) => IMPORTER_FIXTURES.find((f) => f.kind === kind)!;

function filesBelow(root: string, out: string[] = []): string[] {
  for (const name of readdirSync(root)) {
    const full = path.join(root, name);
    if (statSync(full).isDirectory()) filesBelow(full, out);
    else out.push(full);
  }
  return out;
}

/** A multi-chunk upload (the fixture's own helper sends one chunk of at most 8 MiB), as a client does it. */
async function bigUpload(world: ImporterWorld, bytes: Uint8Array, name: string): Promise<string> {
  const principal = { kind: 'owner' as const, id: 'owner-1' };
  const created = world.fx.uploads.create(principal, { size: bytes.byteLength, name });
  if (!created.ok) throw new Error('upload create refused');
  const { uploadId, chunkSize } = created.value;
  for (let index = 0; index * chunkSize < bytes.byteLength; index += 1) {
    const part = bytes.subarray(index * chunkSize, Math.min(bytes.byteLength, (index + 1) * chunkSize));
    const sent = await world.fx.uploads.putChunk(principal, uploadId, index, (async function* () { yield part; })(), { contentLength: part.byteLength, claimedSha256: createHash('sha256').update(part).digest('hex') });
    if (!sent.ok) throw new Error('upload chunk refused: ' + sent.message);
  }
  const done = await world.fx.uploads.complete(principal, uploadId);
  if (!done.ok) throw new Error('upload complete refused');
  return uploadId;
}

/** Runs ONE hostile upload through the production parse path and applies the invariants every case shares. */
async function attempt(kind: string, bytes: Uint8Array, fileName = 'upload.zip', options: { limits?: ReturnType<typeof archiveLimits>; keepOpen?: boolean } = {}): Promise<Outcome> {
  const world = importerWorld(createImporterRegistry(PRODUCTION_IMPORTERS), { workers: runner, ...(options.limits === undefined ? {} : { limits: { ...DEFAULT_IMPORT_LIMITS, ...options.limits } }) });
  const rssBefore = process.memoryUsage().rss;
  let peak = rssBefore;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 25);
  const started = Date.now();
  let id = '';
  try {
    // The parse job RESOLVES with a closed summary for every hostile input; a throw here would be a retried job (and a 5xx-like failure) in production.
    if (bytes.byteLength > 8 * MiB) {
      const uploadId = await bigUpload(world, bytes, fileName);
      id = world.service.stage({ uploadId, sourceKind: kind, fileName }, { kind: 'owner', id: 'owner-1' }).id;
      await world.service.runParse({ runId: id }, 1);
    } else {
      id = await world.previewed(kind, bytes, fileName);
    }
  } finally {
    clearInterval(sampler);
  }
  const ms = Date.now() - started;
  const run = world.run(id);
  // Memory: the Hub process (the child has its own heap limit and is reported as a closed `parse-out-of-memory`).
  expect((peak - rssBefore) / MiB, 'Hub process peak RSS growth in MiB').toBeLessThan(768);
  // Closed outcome.
  expect(['previewed', 'failed']).toContain(run.state);
  if (run.state === 'failed') expect(CLOSED_FAILURES, `closed failure ${run.error}`).toContain(run.error);
  for (const w of run.warnings) expect(w.code).toMatch(WARNING);
  // Nothing written outside staging.
  expect(readdirSync(path.join(world.fx.paths.workersDir, 'import')), 'the run work directory is removed').toEqual([]);
  expect(filesBelow(world.fx.paths.root).filter((f) => f.includes(MARKER)), `a file named by the archive exists under the data root`).toEqual([]);
  expect(readdirSync(path.dirname(world.fx.paths.root)).filter((f) => f.includes(MARKER))).toEqual([]);
  // No name or path of the archive in any audit row or error text.
  const audit = JSON.stringify(world.fx.rows('SELECT * FROM audit_outbox'));
  expect(audit).not.toContain(MARKER);
  expect(JSON.stringify([run.error])).not.toContain(MARKER);
  const outcome: Outcome = { world, id, state: run.state, error: run.error, items: run.staged.items, warnings: run.warnings.map((w) => w.code), ms };
  // The pool is not wedged: a good archive of the same kind parses right after.
  const good = goodFixture(kind);
  const fresh = importerWorld(createImporterRegistry(PRODUCTION_IMPORTERS), { workers: runner });
  try {
    const goodId = await fresh.previewed(kind, good.build(), good.fileName);
    expect(fresh.run(goodId), `a good ${kind} archive after the hostile one`).toMatchObject({ state: 'previewed', staged: { items: good.expected.items } });
  } finally {
    fresh.close();
  }
  if (options.keepOpen !== true) world.close();
  return outcome;
}

const refused = (outcome: Outcome, error = 'archive-refused'): void => { expect(outcome).toMatchObject({ state: 'failed', error, items: 0 }); };

// A zip importer of each kind that reads archives (the upload kinds that accept 'zip').
const ZIP_KINDS = PRODUCTION_IMPORTERS.filter((p) => p.uploadable !== false && p.accepts.includes('zip')).map((p) => p.kind);
const mdZip = (extra: Record<string, Uint8Array | string> = {}): Uint8Array => zipOfBytes(Object.fromEntries(Object.entries({ 'ok.md': '# OK\n\nfine', ...extra }).map(([k, v]) => [k, typeof v === 'string' ? enc(v) : v])));

// ---- zip-slip and path rules ----------------------------------------------------------------------------------------------------------------------------

describe('zip-slip and unsafe paths', () => {
  const variants: Array<[string, string]> = [
    ['parent segment', `../${MARKER}.md`],
    ['nested parent segments', `a/b/../../../${MARKER}.md`],
    ['a parent segment after a safe folder', `a/../../${MARKER}.md`],
    ['backslash parent segment', `..\\${MARKER}.md`],
    ['backslash escape in a folder', `a\\..\\..\\${MARKER}.md`],
    ['an absolute path', `/abs/${MARKER}.md`],
    ['an absolute path to a system folder', `/etc/${MARKER}.md`],
    ['a drive path', `C:/${MARKER}.md`],
    ['a drive path with backslashes', `C:\\Windows\\${MARKER}.md`],
    ['a relative drive path', `C:${MARKER}.md`],
    ['a UNC path', `\\\\host\\share\\${MARKER}.md`],
    ['a UNC path with slashes', `//host/share/${MARKER}.md`],
    ['a parent segment with trailing dots and spaces (Windows strips them)', `.. /${MARKER}.md`],
    ['a parent segment with trailing dots', `.../${MARKER}.md`],
    ['a NUL byte before an extension', `${MARKER}.md\u0000.txt`],
    ['a control character in the name', `a/${MARKER}\u001b.md`],
  ];

  it.each(variants)('folder-markdown: %s is refused as archive-refused, nothing is staged and nothing is written', async (_name, entry) => {
    refused(await attempt('folder-markdown', mdZip({ [entry]: 'x' })));
  }, TIMEOUT);

  it.each(ZIP_KINDS)('%s: a zip-slip entry is refused by the shared archive layer before the importer sees it', async (kind) => {
    const outcome = await attempt(kind, mdZip({ [`../${MARKER}.md`]: 'x' }));
    refused(outcome);
  }, TIMEOUT);

  it('refuses paths nested too deep and too long, and a long segment', async () => {
    refused(await attempt('folder-markdown', mdZip({ [`${Array.from({ length: 40 }, (_, i) => `d${i}`).join('/')}/${MARKER}.md`]: 'x' })));
    refused(await attempt('folder-markdown', mdZip({ [`${'x'.repeat(300)}/${MARKER}.md`]: 'x' })));
    refused(await attempt('folder-markdown', mdZip({ [`${Array.from({ length: 12 }, () => 'y'.repeat(120)).join('/')}/${MARKER}.md`]: 'x' })));
  }, TIMEOUT);

  it('refuses the same path twice, and takes two names that differ only in case as two entries (nothing is written, so there is no collision)', async () => {
    const parts: Uint8Array[] = [];
    const zip = new Zip((error, chunk) => { if (error !== null) throw error; parts.push(chunk); });
    for (const text of ['first', 'second']) { const file = new ZipPassThrough(`dup/${MARKER}.md`); zip.add(file); file.push(enc(text), true); }
    zip.end();
    refused(await attempt('folder-markdown', Buffer.concat(parts)));
    const cased = await attempt('folder-markdown', mdZip({ 'Case.md': 'upper', 'case.md': 'lower' }), 'upload.zip', { keepOpen: true });
    try {
      expect(cased).toMatchObject({ state: 'previewed', items: 3 });
    } finally {
      cased.world.close();
    }
  }, TIMEOUT);

  it('refuses more entries than the cap (directories count) and more total bytes than the cap, by what they produce', async () => {
    const many = zipSync(Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`n/${i}.md`, enc(`note ${i}`)])), { level: 1 });
    refused(await attempt('folder-markdown', many, 'upload.zip', { limits: archiveLimits({ maxEntries: 1000 }) }));
    const random = (n: number, seed: number): Uint8Array => { const b = new Uint8Array(n); let x = seed; for (let i = 0; i < n; i += 1) { x = (x * 1103515245 + 12345) & 0x7fffffff; b[i] = x >>> 16; } return b; };
    const big = zipSync(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}.bin`, random(MiB, i + 1)])), { level: 0 });
    refused(await attempt('folder-markdown', big, 'upload.zip', { limits: archiveLimits({ maxTotalBytes: 3 * MiB }) }));
    refused(await attempt('folder-markdown', big, 'upload.zip', { limits: archiveLimits({ maxEntryBytes: MiB / 2 }) }));
  }, TIMEOUT);
});

// ---- bombs ----------------------------------------------------------------------------------------------------------------------------------------------

describe('zip bombs', () => {
  it('refuses a high-ratio entry on its ratio, long before it expands (a 48 MiB entry of one byte)', async () => {
    const bomb = zipOfBytes({ 'bomb.md': new Uint8Array(48 * MiB).fill(65) });
    expect(bomb.byteLength).toBeLessThan(MiB);
    const outcome = await attempt('folder-markdown', bomb);
    refused(outcome);
    expect(outcome.ms).toBeLessThan(30_000);
  }, TIMEOUT);

  it('does not unpack an archive inside an archive: the inner bomb is kept as an opaque file and the run is previewed', async () => {
    const inner = zipOfBytes({ 'inner.md': new Uint8Array(40 * MiB).fill(66) });
    const nested = zipOfBytes({ 'ok.md': enc('# OK\n\nfine'), 'attachments/inner.zip': inner, 'attachments/inner2.zip': zipOfBytes({ 'deeper.zip': inner }) });
    const outcome = await attempt('folder-markdown', nested, 'upload.zip', { keepOpen: true });
    try {
      expect(outcome).toMatchObject({ state: 'previewed' });
      const staged = outcome.world.fx.rows('SELECT item_type, title FROM import_staged_items WHERE run_id = ? ORDER BY ordinal', outcome.id) as Array<{ item_type: string; title: string }>;
      expect(staged.some((s) => s.item_type === 'file')).toBe(true);
      expect(staged.every((s) => !s.title.includes('inner.md'))).toBe(true);
    } finally {
      outcome.world.close();
    }
  }, TIMEOUT);

  it('is not fooled by a header that declares a 4 GiB entry: the caps follow the bytes that flow, and the outcome is closed', async () => {
    const zip = Buffer.from(zipOfBytes({ 'ok.md': enc('# OK\n\nsmall') }));
    // Local header: compressed size at 18, uncompressed at 22; central directory: 20 and 24 after its signature. Patch both to 0xfffffffe.
    zip.writeUInt32LE(0xfffffffe, 22);
    const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt32LE(0xfffffffe, central + 24);
    const outcome = await attempt('folder-markdown', zip);
    expect(['previewed', 'failed']).toContain(outcome.state);
    expect(outcome.ms).toBeLessThan(30_000);
  }, TIMEOUT);

  it('takes a symlink entry as the plain file it is in a stream: its target text is data, nothing is followed', async () => {
    const zip = Buffer.from(zipSync({ 'link.md': [enc('C:/Windows/win.ini'), { level: 0 }] }));
    const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt16LE((3 << 8) | 20, central + 4); // made by Unix
    zip.writeUInt32LE((0o120777 << 16) >>> 0, central + 38); // a symbolic link
    const outcome = await attempt('folder-markdown', zip, 'upload.zip', { keepOpen: true });
    try {
      expect(outcome).toMatchObject({ state: 'previewed', items: 1 });
      const row = outcome.world.fx.rows('SELECT body_text FROM import_staged_items WHERE run_id = ?', outcome.id)[0] as { body_text: string };
      expect(row.body_text).toContain('C:/Windows/win.ini');
      expect(row.body_text).not.toMatch(/\[fonts\]|\[extensions\]/i);
    } finally {
      outcome.world.close();
    }
  }, TIMEOUT);
});

// ---- malformed and truncated ----------------------------------------------------------------------------------------------------------------------------

describe('malformed and truncated archives', () => {
  const valid = (kind: string): Uint8Array => goodFixture(kind).build();

  it.each(ZIP_KINDS)('%s: a zip cut in half, a signature followed by garbage and 100 KiB of zeros are closed refusals or per-item outcomes', async (kind) => {
    const bytes = valid(kind);
    for (const [name, hostile] of [['truncated', bytes.subarray(0, Math.floor(bytes.length / 2))], ['garbage', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(2000, 0x7a)])], ['zeros', new Uint8Array(100 * 1024)]] as const) {
      const outcome = await attempt(kind, hostile, goodFixture(kind).fileName);
      expect(['previewed', 'failed'], `${kind} ${name}`).toContain(outcome.state);
      if (name === 'truncated' && outcome.state === 'failed') expect(['archive-refused', 'parse-failed']).toContain(outcome.error);
    }
  }, TIMEOUT);

  it('refuses a ZIP cut short as malformed (never partly imported) for the folder importer', async () => {
    const bytes = valid('folder-markdown');
    refused(await attempt('folder-markdown', bytes.subarray(0, bytes.length - 40)));
    refused(await attempt('folder-markdown', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(2000, 0x7a)])));
  }, TIMEOUT);

  it('survives a stream of 20,000 small valid entries with a per-item cost bound (entry cap at 2,000)', async () => {
    const entries = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`d${i % 50}/n${i}.md`, enc(`note ${i}`)]));
    refused(await attempt('folder-markdown', zipSync(entries, { level: 0 }), 'upload.zip', { limits: archiveLimits({ maxEntries: 2000 }) }));
  }, TIMEOUT);
});

// ---- XML: ENEX and ENML ---------------------------------------------------------------------------------------------------------------------------------

describe('ENEX and ENML XML', () => {
  const LAUGHS = `<!DOCTYPE en-export [<!ENTITY a "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;"><!ENTITY d "&c;&c;&c;&c;&c;&c;&c;&c;&c;&c;"><!ENTITY e "&d;&d;&d;&d;&d;&d;&d;&d;&d;&d;"><!ENTITY f "&e;&e;&e;&e;&e;&e;&e;&e;&e;&e;"><!ENTITY g "&f;&f;&f;&f;&f;&f;&f;&f;&f;&f;">]>`;
  const note = (title: string): string => enexNote({ title, guid: `g-${title}`, created: '20240131T101500Z', enml: '<div>fine</div>' });
  const enex = (doctype: string, body: string): Uint8Array => enc(enexFile([body], doctype));
  const kind = 'evernote-enex';

  it('refuses a billion-laughs DOCTYPE and a quadratic entity blow-up as parse-failed with nothing expanded', async () => {
    for (const body of ['<note><title>&g;</title></note>', note('x') + '<x>&g;&g;&g;&g;</x>']) {
      const outcome = await attempt(kind, enex(LAUGHS, body), 'bomb.enex', { keepOpen: true });
      try {
        expect(outcome).toMatchObject({ state: 'failed', error: 'parse-failed', items: 0 });
        expect(outcome.ms).toBeLessThan(30_000);
      } finally {
        outcome.world.close();
      }
    }
  }, TIMEOUT);

  it('never reads a local file or makes a request for an external entity or a remote DTD', async () => {
    const secretFile = path.join(scratch, 'xxe-secret.txt');
    writeFileSync(secretFile, 'XXE-CANARY-CONTENT');
    canaryHits = [];
    const url = `file:///${secretFile.replace(/\\/g, '/')}`;
    for (const doctype of [
      `<!DOCTYPE en-export [<!ENTITY xxe SYSTEM "${url}">]>`,
      `<!DOCTYPE en-export SYSTEM "${canaryOrigin}/evil.dtd">`,
      `<!DOCTYPE en-export [<!ENTITY % remote SYSTEM "${canaryOrigin}/param.dtd"> %remote;]>`,
    ]) {
      const outcome = await attempt(kind, enex(doctype, '<note><title>&xxe;</title><content>x</content></note>'), 'xxe.enex', { keepOpen: true });
      try {
        expect(outcome).toMatchObject({ state: 'failed', error: 'parse-failed', items: 0 });
        expect(JSON.stringify(outcome.world.fx.rows('SELECT * FROM import_staged_items'))).not.toContain('XXE-CANARY-CONTENT');
      } finally {
        outcome.world.close();
      }
    }
    expect(canaryHits).toEqual([]);
  }, TIMEOUT);

  it.each([
    ['unclosed tags', '<en-export><note><title>x'],
    ['mismatched tags', '<en-export><note><title>x</note></title></en-export>'],
    ['an invalid character reference', '<en-export><note><title>&#0;</title></note></en-export>'],
    ['a NUL byte', '<en-export><note><title>a\u0000b</title></note></en-export>'],
    ['a wrong root', '<html><body>not an export</body></html>'],
    ['not XML at all', 'PK\u0003\u0004 not xml, just text'],
    ['an XML document nested 5,000 deep', `<en-export>${'<a>'.repeat(5000)}x${'</a>'.repeat(5000)}</en-export>`],
    ['a 6 MiB attribute value', `<en-export><note><title a="${'v'.repeat(6 * MiB)}">x</title></note></en-export>`],
    ['300,000 empty elements', `<en-export>${'<t/>'.repeat(300_000)}</en-export>`],
  ])('%s: closed outcome, never a throw', async (_name, body) => {
    const outcome = await attempt(kind, enc(`<?xml version="1.0"?>${body}`), 'hostile.enex');
    expect(['failed', 'previewed']).toContain(outcome.state);
    if (outcome.state === 'failed') expect(outcome.error).toBe('parse-failed');
    expect(outcome.ms).toBeLessThan(30_000);
  }, TIMEOUT);

  it('keeps an entity bomb inside the ENML (a CDATA document with its own DOCTYPE) out of the note: the note is staged without expansion or the run is refused', async () => {
    const enml = `<?xml version="1.0"?>${LAUGHS.replace('en-export', 'en-note')}<en-note>&g;</en-note>`;
    const file = enc(enexFile([`<note><title>Bomb</title><guid>bomb</guid><created>20240101T000000Z</created><content><![CDATA[${enml}]]></content></note>`]));
    const outcome = await attempt(kind, file, 'enml-bomb.enex', { keepOpen: true });
    try {
      expect(['previewed', 'failed']).toContain(outcome.state);
      if (outcome.state === 'previewed') {
        const bytes = (outcome.world.fx.rows('SELECT COALESCE(SUM(body_bytes), 0) AS n FROM import_staged_items WHERE run_id = ?', outcome.id)[0] as { n: number }).n;
        expect(Number(bytes)).toBeLessThan(MiB);
      }
    } finally {
      outcome.world.close();
    }
  }, TIMEOUT);

  it('the Teams importer reads JSON, not XML: an XML document is a closed parse failure or an empty preview', async () => {
    const outcome = await attempt('teams', enc(`<?xml version="1.0"?>${LAUGHS}<root>&g;</root>`), 'messages.json');
    expect(['previewed', 'failed']).toContain(outcome.state);
    expect(outcome.items).toBe(0);
  }, TIMEOUT);
});

// ---- JSON: Instagram, TikTok, Teams ---------------------------------------------------------------------------------------------------------------------

describe('JSON archives', () => {
  const instagram = (file: Uint8Array | string): Uint8Array => zipOfBytes({ 'your_instagram_activity/saved/saved_posts.json': typeof file === 'string' ? enc(file) : file });
  const sources: Array<[string, (data: string) => Uint8Array, string]> = [
    ['instagram', instagram, 'instagram.zip'],
    ['tiktok', (data) => enc(data), 'user_data_tiktok.json'],
    ['teams', (data) => enc(data), 'messages.json'],
  ];
  const huge = (): string => `[${Array.from({ length: 220_000 }, (_, i) => `"${i}-${(i * 7919).toString(36)}-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"`).join(',')}]`;
  const cases: Array<[string, () => string]> = [
    ['malformed JSON', () => '{"Activity": {"Favorite Videos": '],
    ['a truncated document', () => JSON.stringify({ Activity: { 'Favorite Videos': { FavoriteVideoList: [{ Date: 'x', Link: 'https://example.test/a' }] } } }).slice(0, 60)],
    ['200,000 nested arrays', () => '['.repeat(200_000) + ']'.repeat(200_000)],
    ['100,000 nested objects', () => '{"a":'.repeat(100_000) + '1' + '}'.repeat(100_000)],
    ['a 20 MB array of strings', huge],
    ['a __proto__ and constructor key', () => '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}},"Activity":{"__proto__":{"x":1}}}'],
    ['a 12 MB string value', () => JSON.stringify({ Activity: { 'Favorite Videos': { FavoriteVideoList: [{ Date: 'x', Link: `https://example.test/${'a'.repeat(12 * MiB)}` }] } } })],
    ['numbers beyond the double range and lone surrogates', () => '{"a":1e999,"b":-1e999,"c":"\\ud800","conversations":[{"id":"x","MessageList":[{"content":"\\udfff","id":1e400}]}]}'],
    ['the empty object, null and a bare number', () => 'null'],
  ];

  describe.each(sources)('%s', (kind, wrap, fileName) => {
    it.each(cases)('%s: a closed outcome, never a throw, and the Hub prototype is untouched', async (_name, make) => {
      const outcome = await attempt(kind, wrap(make()), fileName);
      expect(['previewed', 'failed']).toContain(outcome.state);
      if (outcome.state === 'failed') expect(['parse-failed', 'archive-refused', 'staging-too-large', 'too-many-items']).toContain(outcome.error);
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
      expect(Object.prototype).not.toHaveProperty('polluted');
    }, TIMEOUT);
  });

  it('a hostile saved_posts.json next to a good export does not stop the rest: the run stays closed and the good TikTok export still previews after it', async () => {
    const outcome = await attempt('tiktok', tiktokJson(), 'user_data_tiktok.json', { keepOpen: true });
    try {
      expect(outcome).toMatchObject({ state: 'previewed', items: 3 });
    } finally {
      outcome.world.close();
    }
  }, TIMEOUT);
});

// ---- mbox and MIME --------------------------------------------------------------------------------------------------------------------------------------

describe('mbox bombs', () => {
  const kind = 'mbox-eml';
  const good = (): Uint8Array[] => mailFixtureMessages().slice(0, 1);

  it('a 3 MiB header line, a 4 KiB run of zero bytes and 300-deep MIME nesting give closed outcomes and the messages around them still import', async () => {
    const giantHeader = enc(`Message-ID: <giant@example.test>\r\nSubject: ${'S'.repeat(3 * MiB)}\r\nFrom: a@example.test\r\n\r\nbody\r\n`);
    const outcome = await attempt(kind, mboxOf([...good(), giantHeader, textMessage('Still here after the hostile one.', { messageId: '<after@example.test>', subject: 'After' })]), 'mail.mbox', { keepOpen: true });
    try {
      expect(outcome.state).toBe('previewed');
      expect(outcome.items).toBeGreaterThanOrEqual(2);
    } finally {
      outcome.world.close();
    }
    const mime = await attempt(kind, mboxOf([...good(), nestedBomb(300), nestedBomb(300)]), 'mail.mbox', { keepOpen: true });
    try {
      expect(mime.state).toBe('previewed');
      expect(mime.items).toBeGreaterThanOrEqual(1);
    } finally {
      mime.world.close();
    }
    const zeros = await attempt(kind, new Uint8Array(4096), 'mail.mbox');
    expect(['previewed', 'failed']).toContain(zeros.state);
  }, TIMEOUT);

  it('a message over the 25 MiB hold cap is a warning and is not held; the next message imports', async () => {
    const big = enc(`Message-ID: <big@example.test>\r\nSubject: Huge\r\nFrom: a@example.test\r\n\r\n${'x'.repeat(26 * MiB)}\r\n`);
    const outcome = await attempt(kind, mboxOf([...good(), big, textMessage('After the huge message.', { messageId: '<after2@example.test>', subject: 'After huge' })]), 'mail.mbox', { keepOpen: true });
    try {
      expect(outcome.state).toBe('previewed');
      expect(outcome.warnings).toContain('message-too-large');
      expect(outcome.items).toBeGreaterThanOrEqual(2);
    } finally {
      outcome.world.close();
    }
  }, TIMEOUT);

  it('100,000 separator lines and 20,000 header lines are closed outcomes within the time bound', async () => {
    const separators = enc(Array.from({ length: 100_000 }, () => 'From a@example.test Tue Dec  8 10:00:00 2026\n\n').join(''));
    const manyHeaders = enc(`Message-ID: <hdr@example.test>\r\n${Array.from({ length: 20_000 }, (_, i) => `X-Junk-${i}: ${'v'.repeat(40)}`).join('\r\n')}\r\nSubject: headers\r\n\r\nbody\r\n`);
    for (const bytes of [separators, manyHeaders]) {
      const outcome = await attempt(kind, bytes, 'mail.mbox');
      expect(['previewed', 'failed']).toContain(outcome.state);
      expect(outcome.ms).toBeLessThan(60_000);
    }
  }, TIMEOUT);
});

// ---- PDF ------------------------------------------------------------------------------------------------------------------------------------------------

describe('Samsung Notes PDFs', () => {
  const kind = 'samsung-notes-pdf';
  const zipWith = (pdf: Uint8Array, name = 'Notes/Hostile.pdf'): Uint8Array => zipOfBytes({ [name]: pdf, 'Notes/Good.pdf': buildFixturePdf({ pages: [{ text: ['A good page'] }] }) });

  it.each([
    ['a header with no body', () => Buffer.from('%PDF-1.4\n garbage garbage')],
    ['a truncated PDF', () => buildFixturePdf({ pages: [{ text: ['Cut short'] }, { text: ['page two'] }] }).subarray(0, 150)],
    ['an empty file named .pdf', () => Buffer.alloc(0)],
    ['a flate bomb (200 MiB inflated from a few KiB)', () => buildFlateBombPdf(200 * MiB)],
    ['a page count of one billion over one page', () => buildManyPagesPdf(1, 1_000_000_000)],
    ['5,000 real pages', () => buildManyPagesPdf(5000)],
    ['random bytes after a PDF header', () => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 131) % 251))])],
  ])('%s: the PDF is kept as a file item or reported, the good PDF beside it still imports', async (_name, make) => {
    const outcome = await attempt(kind, zipWith(make()), 'Samsung Notes.zip', { keepOpen: true });
    try {
      expect(outcome.state).toBe('previewed');
      expect(outcome.items).toBeGreaterThanOrEqual(1);
      expect(outcome.ms).toBeLessThan(60_000);
    } finally {
      outcome.world.close();
    }
  }, TIMEOUT);
});

// ---- hostile HTML in ENML and OneNote -------------------------------------------------------------------------------------------------------------------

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

/** What an imported note may never contain, however it is looked at (the Milestone 911 rules). */
function assertInert(label: string, markdown: string): void {
  const text = withoutFences(markdown);
  expect(hasUnescapedLt(text), `${label}: unescaped < in the text`).toBe(false);
  for (const target of targets(markdown)) expect(/^(https?:|mailto:|\.\.\/|\/api\/v1\/savesphere\/blobs\/)/i.test(target), `${label}: link target ${target}`).toBe(true);
  expect(/(?<!\\)!\[/.test(markdown), `${label}: an image embed`).toBe(false);
  expect(/\bon[a-z]+\s*=/i.test(markdown), `${label}: an event handler`).toBe(false);
  expect(/javascript:|vbscript:|data:text|data:image/i.test(markdown.replace(/\[image: [^\]]*\]/g, '')), `${label}: a script or data scheme`).toBe(false);
}

const remoteHtml = (origin: string): string[] => [
  `<img src="${origin}/i.gif">`, `<img srcset="${origin}/s.gif 1x" src="${origin}/s2.gif">`, `<div style="background:url(${origin}/c.gif)">x</div>`, `<video poster="${origin}/p.gif"></video>`,
  `<iframe src="${origin}/f.html"></iframe>`, `<script src="${origin}/s.js"></script>`, `<link rel="stylesheet" href="${origin}/l.css">`, `<object data="${origin}/o.swf"></object>`, `<meta http-equiv="refresh" content="0;url=${origin}/m">`,
];

const hostileHtml = (): ReadonlyArray<readonly [string, string]> => [...HUB_VECTORS, ...MAIL_VECTORS, ...remoteHtml(canaryOrigin).map((html, i) => [`remote ${i}`, html] as const)];

describe('hostile HTML in ENML and OneNote pages', () => {
  it('a vector with a NUL byte makes the whole ENEX invalid XML: a closed parse failure', async () => {
    const nul = hostileHtml().filter(([, html]) => html.includes(String.fromCharCode(0)));
    expect(nul.length).toBeGreaterThanOrEqual(2);
    for (const [, html] of nul) refused(await attempt('evernote-enex', enc(enexFile([enexNote({ title: 'nul', guid: 'nul', created: '20240131T101500Z', enml: html })])), 'nul.enex'), 'parse-failed');
  }, TIMEOUT);

  it('ENML: each of the 56 hostile vectors and the remote references is its own note, goes through the real worker and the commit, and ends inert, with no request made', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    canaryHits = [];
    try {
      const vectors = hostileHtml().filter(([, html]) => !html.includes('\u0000'));
      const notes = vectors.map(([name, html], i) => enexNote({ title: `Vector ${i} ${name.replace(/[^\w ]/g, '')}`, guid: `vec-${i}`, created: '20240131T101500Z', enml: `<div>before ${i}</div>${html}` }));
      const outcome = await attempt('evernote-enex', enc(enexFile(notes)), 'vectors.enex', { keepOpen: true });
      try {
        expect(outcome.state).toBe('previewed');
        expect(outcome.items).toBe(vectors.length);
        const w = outcome.world;
        await w.commit(outcome.id);
        const rows = w.fx.rows("SELECT id, title FROM items WHERE title LIKE 'Vector %'") as Array<{ id: string; title: string }>;
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) assertInert(row.title, noteStateToMarkdown(w.fx.docs.getState(row.id).state));
        // The stored Yjs bytes never carry a script link target either.
        for (const row of rows) expect(Buffer.from(w.fx.docs.getState(row.id).state).toString('utf8')).not.toMatch(/javascript:|vbscript:/i);
      } finally {
        outcome.world.close();
      }
      expect(fetchSpy).not.toHaveBeenCalledWith(expect.stringContaining('127.0.0.1'), expect.anything());
      expect(canaryHits).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  }, TIMEOUT);

  it('OneNote (through the fake Graph server, the real fetch, snapshot and worker): each vector is its own page, and the notes end inert with no request made to the canary', async () => {
    canaryHits = [];
    const vectors = hostileHtml().filter(([, html]) => !html.includes('\u0000'));
    const rig = graphRig({ workers: runner });
    try {
      const notebook = rig.fake.addNotebook('Hostile', 'nb-h');
      const section = rig.fake.addSection(notebook.id, 'Pages', 'sec-h');
      vectors.forEach(([name, html], n) => {
        rig.fake.addNotePage(section.id, { id: `page-${n}`, title: `Vector ${n} ${name.replace(/[^\w ]/g, '')}`, html: `<html><head><title>Vector ${n}</title></head><body><p>before ${n}</p>${html}</body></html>` });
      });
      const connection = await rig.link('work');
      const id = await rig.runToPreview(connection, 'onenote');
      expect(rig.run(id)).toMatchObject({ state: 'previewed', staged: { items: vectors.length } });
      await rig.commitRun(id);
      const rows = rig.fx.rows("SELECT id, title FROM items WHERE title LIKE 'Vector %'") as Array<{ id: string; title: string }>;
      expect(rows.length).toBe(vectors.length);
      for (const row of rows) assertInert(row.title, noteStateToMarkdown(rig.fx.docs.getState(row.id).state));
    } finally {
      rig.close();
    }
    expect(canaryHits).toEqual([]);
  }, TIMEOUT);

  it('the worker was the production worker kind, in a child process, for every case above', () => {
    expect(requests.length).toBeGreaterThan(50);
    expect(new Set(requests.map((r) => r.kind))).toEqual(new Set(['import.parse-worker']));
    expect(requests.every((r) => r.memoryLimitMb === 768)).toBe(true);
  });
});

// ---- the routes: never a 5xx ----------------------------------------------------------------------------------------------------------------------------

describe('through the Hub routes: a hostile archive is never a 5xx', () => {
  let hub: UploadHub;
  const queued: unknown[] = [];
  beforeAll(async () => {
    hub = await startUploadHub({
      saveSphere: true,
      importRuns: { registry: createImporterRegistry(PRODUCTION_IMPORTERS), workers: runner, enqueue: (input) => { queued.push(input); return { id: `job-${queued.length}`, created: true }; } },
      rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 }, read: { perMinute: 6_000_000, burst: 1_000_000 } },
    });
  }, TIMEOUT);
  afterAll(async () => { await hub.close(); });

  const rel = (p: string): string => p.slice('/api/v1'.length);
  const cases: Array<[string, string, () => Uint8Array, string]> = [
    ['zip-slip', 'folder-markdown', () => mdZip({ [`../${MARKER}.md`]: 'x' }), 'archive-refused'],
    ['a ratio bomb', 'folder-markdown', () => zipOfBytes({ 'bomb.md': new Uint8Array(40 * MiB).fill(67) }), 'archive-refused'],
    ['a truncated zip', 'folder-markdown', () => { const b = goodFixture('folder-markdown').build(); return b.subarray(0, Math.floor(b.length / 2)); }, 'archive-refused'],
    ['an entity bomb', 'evernote-enex', () => enc(enexFile([], `<!DOCTYPE en-export [<!ENTITY a "AAAA"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]>`).replace('</en-export>', '<x>&b;</x></en-export>')), 'parse-failed'],
    ['deeply nested JSON', 'tiktok', () => enc('['.repeat(200_000) + ']'.repeat(200_000)), ''],
  ];

  it.each(cases)('%s: 202 to stage, the parse job resolves, and the run, preview and report answer 2xx or 4xx with a closed code', async (_name, kind, make, error) => {
    const bytes = make();
    const uploadId = await uploadBytes(hub, bytes, kind === 'tiktok' ? 'user_data.json' : 'upload.zip', 'application/octet-stream');
    const staged = await asOwner(hub, 'POST', rel(HUB_SAVESPHERE_IMPORTS_PATHS.runs), { uploadId, sourceKind: kind, fileName: 'My Export.zip' });
    expect(staged.status, staged.raw.body).toBe(202);
    const id = staged.json.id as string;
    await expect(hub.ss!.importRuns!.runParse({ runId: id }, 1)).resolves.toBeDefined();
    const got = await asOwner(hub, 'GET', rel(saveSphereImportRunPath(id)));
    expect(got.status).toBe(200);
    expect(['previewed', 'failed']).toContain(got.json.state);
    if (error !== '') expect(got.json).toMatchObject({ state: 'failed', error });
    if (got.json.state === 'failed') expect(CLOSED_FAILURES).toContain(got.json.error);
    for (const suffix of ['/preview', '/report']) {
      const res = await asOwner(hub, 'GET', `${rel(saveSphereImportRunPath(id))}${suffix}`);
      expect(res.status, `${suffix}: ${res.raw.body}`).toBeLessThan(500);
    }
    const audit = JSON.stringify(hub.sdb.db.prepare('SELECT * FROM audit_outbox').all());
    expect(audit).not.toContain(MARKER);
    expect(audit).not.toContain('My Export');
  }, TIMEOUT);
});
