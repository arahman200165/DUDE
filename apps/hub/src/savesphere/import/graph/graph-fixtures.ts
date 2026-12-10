import { zipSync } from 'fflate';
import { noteStateToMarkdown } from '@dude-devtools/savesphere-doc';
import { GRAPH_CONSUMER_TENANT_ID } from '@dude-devtools/contracts/hub';
import type { GraphConnector, GraphSecrets } from '../../mail/graph/graph-connector.js';
import { createGraphConnector } from '../../mail/graph/graph-connector.js';
import { FAKE_WORK_TENANT, FakeGraph } from '../../mail/graph/fake-graph.js';
import { MICROSOFT_GRAPH_ENDPOINTS } from '../../mail/graph/graph-oauth.js';
import { openCaptureFixture } from '../../capture/capture-fixture.js';
import { createImportRunService } from '../import-run-service.js';
import type { ImportRunPrincipal, ImportRunService } from '../import-run-service.js';
import { inProcessImportWorkers } from '../import-run-fixture.js';
import { createImporterRegistry } from '../importer-registry.js';
import { PRODUCTION_IMPORTERS } from '../importers.js';
import type { EnqueueInput } from '../../../queue/job-queue.js';
import type { WorkerRunner } from '../../../workers/worker-pool.js';
import { SNAPSHOT_MANIFEST_PATH, snapshotPagePath, snapshotResourcePath } from './graph-snapshot.js';
import type { SnapshotManifest } from './graph-snapshot.js';

/**
 * Spec kit for the Graph importers (32-SS3, Milestone 918): invented OneNote and Teams content on the M908 `FakeGraph`, a snapshot builder for the importer's own specs, and a rig that wires the REAL Graph
 * connector (link, token refresh and rotation, the closed access failures) to the import run service on a real `savesphere.db`, with a fake clock for the throttle and a queue the spec drains by hand. Spec
 * support only. Every notebook, page and message here is invented.
 *
 * How Milestone 922's generic loop covers a Graph kind: `IMPORTER_FIXTURES` has a `graph` entry on the OneNote fixture (`populate(fake, changed)`); a Graph fixture is run with `graphRig().runToPreview(...)`
 * (create, list, fetch, parse) instead of `world.previewed(kind, bytes)`, then `commitRun` like any other. `build()` of a Graph fixture is the SNAPSHOT ZIP the fetch would hand over (for a direct parse).
 */
export const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
export const PDF_FILE_BYTES = Buffer.from('%PDF-1.4\n% synthetic onenote attachment\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');

export const ONENOTE_PNG_ID = '0-res-png-0001';
export const ONENOTE_PDF_ID = '0-res-pdf-0002';

const pageHtml = (title: string, body: string): string => `<html lang="en-US"><head><title>${title}</title><meta name="created" content="2024-03-12T09:00:00.0000000" /></head><body data-absolute-enabled="true" style="font-family:Calibri;font-size:11pt">${body}</body></html>`;

/** The fixture notebook: "Work Notes" > section group "Projects" > section "Alpha" (two pages) and the section "Inbox" (one page with a picture and tasks). */
export function populateOneNote(fake: FakeGraph, changed = false): void {
  const png = fake.addNoteResource(PNG_BYTES, 'image/png', ONENOTE_PNG_ID);
  const pdf = fake.addNoteResource(PDF_FILE_BYTES, 'application/pdf', ONENOTE_PDF_ID);
  const notebook = fake.addNotebook('Work Notes', 'nb-work');
  const group = fake.addSectionGroup(notebook.id, 'Projects', 'sg-projects');
  const alpha = fake.addSection(group.id, 'Alpha', 'sec-alpha');
  const inbox = fake.addSection(notebook.id, 'Inbox', 'sec-inbox');
  fake.addNotePage(alpha.id, {
    id: 'page-plan', title: 'Plan',
    html: pageHtml('Plan', `<div data-id="_default"><h1>Plan</h1><p>The <b>first</b> step is to <i>ship</i>.</p><p data-tag="to-do">Write the spec</p><p data-tag="to-do:completed">Draw the diagram</p><p><img src="${fake.resourceUrl(png.id)}" data-fullres-src="${fake.resourceUrl(png.id)}" alt="diagram" /></p></div>`),
  });
  fake.addNotePage(alpha.id, { id: 'page-notes', title: 'Notes', html: pageHtml('Notes', `<p>${changed ? 'Edited notes after the first import.' : 'Plain notes about the alpha project.'}</p><ul><li>one</li><li>two</li></ul>`) });
  const files = fake.addNotePage(inbox.id, {
    id: 'page-files', title: 'Files',
    html: pageHtml('Files', `<p>The report:</p><p><object data="${fake.resourceUrl(pdf.id)}" data-attachment="report.pdf" type="application/pdf"></object></p>`),
  });
  if (changed) fake.editNotePage('page-notes', pageHtml('Notes', '<p>Edited notes after the first import.</p><ul><li>one</li><li>two</li></ul>'));
  void files;
}

/** The owner edits the page 'Notes' in OneNote (the same edit `populateOneNote(fake, true)` makes while populating). */
export function editOneNote(fake: FakeGraph): void {
  fake.editNotePage('page-notes', pageHtml('Notes', '<p>Edited notes after the first import.</p><ul><li>one</li><li>two</li></ul>'));
}

/** The snapshot ZIP the fetch of `populateOneNote` hands over (manifest first, resources and HTML before the next page). */
export function onenoteSnapshotZip(changed = false): Uint8Array {
  const png = { id: ONENOTE_PNG_ID, file: snapshotResourcePath(0, 0), size: PNG_BYTES.length, sha256: '', mediaType: 'image/png' };
  const pdf = { id: ONENOTE_PDF_ID, file: snapshotResourcePath(2, 0), size: PDF_FILE_BYTES.length, sha256: '', mediaType: 'application/pdf' };
  const url = (id: string): string => `https://graph.microsoft.com/v1.0/users/me-user/onenote/resources/${id}/$value`;
  const plan = pageHtml('Plan', `<h1>Plan</h1><p>The <b>first</b> step is to <i>ship</i>.</p><p data-tag="to-do">Write the spec</p><p data-tag="to-do:completed">Draw the diagram</p><p><img src="${url(ONENOTE_PNG_ID)}" data-fullres-src="${url(ONENOTE_PNG_ID)}" alt="diagram" /></p>`);
  const notes = pageHtml('Notes', `<p>${changed ? 'Edited notes after the first import.' : 'Plain notes about the alpha project.'}</p>`);
  const files = pageHtml('Files', `<p>The report:</p><p><object data="${url(ONENOTE_PDF_ID)}" data-attachment="report.pdf" type="application/pdf"></object></p>`);
  const manifest: SnapshotManifest = {
    v: 1, kind: 'onenote', account: 'work', accountRef: 'a'.repeat(32),
    pages: [
      { n: 0, id: 'page-plan', title: 'Plan', path: ['Work Notes', 'Projects', 'Alpha'], created: null, modified: '2024-03-12T09:00:00Z', state: 'fetched', resources: [png], missingResources: 0 },
      { n: 1, id: 'page-notes', title: 'Notes', path: ['Work Notes', 'Projects', 'Alpha'], created: null, modified: changed ? '2024-03-14T09:00:00Z' : '2024-03-12T09:00:00Z', state: 'fetched', resources: [], missingResources: 0 },
      { n: 2, id: 'page-files', title: 'Files', path: ['Work Notes', 'Inbox'], created: null, modified: '2024-03-12T09:00:00Z', state: 'fetched', resources: [pdf], missingResources: 0 },
    ],
  };
  const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
  return zipSync({
    [SNAPSHOT_MANIFEST_PATH]: utf8(JSON.stringify(manifest)),
    [snapshotResourcePath(0, 0)]: PNG_BYTES, [snapshotPagePath(0)]: utf8(plan),
    [snapshotPagePath(1)]: utf8(notes),
    [snapshotResourcePath(2, 0)]: PDF_FILE_BYTES, [snapshotPagePath(2)]: utf8(files),
  }, { level: 6 });
}

/** A personal Teams data export (an invented `messages.json`): two conversations, a link, a call event to skip and an HTML message. */
export function teamsExportJson(changed = false): Uint8Array {
  const doc = {
    userId: '8:live:invented', exportDate: '2024-03-20T10:00:00Z',
    conversations: [
      {
        id: '19:invented-thread-1@thread.v2', displayName: 'Weekend plans',
        MessageList: [
          { id: '1710230000001', originalarrivaltime: '2024-03-12T08:30:00.000Z', messagetype: 'RichText/Html', content: '<p>Look at <a href="https://example.test/trail?utm_source=chat">this trail</a> <emoji alt="smile">:)</emoji></p>', displayName: 'Alice' },
          { id: '1710233600002', originalarrivaltime: '2024-03-12T09:30:00.000Z', messagetype: 'Text', content: 'Sounds good, see you at 9', displayName: 'Bob' },
          { id: '1710237200003', originalarrivaltime: '2024-03-12T10:30:00.000Z', messagetype: 'Event/Call', content: '<partlist type="ended"></partlist>', displayName: 'Alice' },
          ...(changed ? [{ id: '1710320000004', originalarrivaltime: '2024-03-13T09:00:00.000Z', messagetype: 'Text', content: 'One more thing: bring water', displayName: 'Alice' }] : []),
        ],
      },
      {
        id: '19:invented-thread-2@thread.v2', displayName: 'Reading list',
        MessageList: [
          { id: '1710240000001', originalarrivaltime: '2024-03-12T12:00:00.000Z', messagetype: 'Text', content: 'Book: The Pragmatic Programmer https://example.test/book', displayName: 'Carol' },
        ],
      },
    ],
  };
  return new TextEncoder().encode(JSON.stringify(doc));
}

// ---- the rig --------------------------------------------------------------------------------------------------------------------------------------------

const OWNER: ImportRunPrincipal = { kind: 'owner', id: 'owner-1' };
const CLIENT_ID = '22222222-3333-4444-5555-666666666666';

class MemorySecrets implements GraphSecrets {
  readonly tokens = new Map<string, string>();
  getToken(id: string): string | null { return this.tokens.get(id) ?? null; }
  putToken(id: string, token: string): void { this.tokens.set(id, token); }
  deleteToken(id: string): boolean { return this.tokens.delete(id); }
}

export interface GraphRigOptions {
  /** Graph requests per slice before the slice yields (a Hub restart in the middle of a run). */
  maxRequestsPerSlice?: number;
  sliceBudgetMs?: number;
  maxInlineWaitMs?: number;
  /** Commit batch size and hooks (Milestone 922: crash between batches, cancel mid-run). */
  /** The worker runner for the parse (default: in process; Milestone 922's hostile suite passes the real worker pool). */
  workers?: WorkerRunner;
  batchMax?: number;
  hooks?: Parameters<typeof createImportRunService>[1]['hooks'];
}

export function graphRig(options: GraphRigOptions = {}) {
  const fx = openCaptureFixture();
  const fake = new FakeGraph();
  // The clock the throttle, the fake and the engine share: sleeping advances it, so no spec waits for real.
  let clock = Date.parse('2026-11-01T08:00:00Z');
  const now = (): number => clock;
  const sleeps: number[] = [];
  const sleep = (ms: number): Promise<void> => { sleeps.push(ms); clock += ms; return Promise.resolve(); };
  fake.now = now;
  const secrets = new MemorySecrets();
  const queued: EnqueueInput[] = [];
  const consumed = new Set<number>();
  const registry = createImporterRegistry(PRODUCTION_IMPORTERS);
  const connector: GraphConnector = createGraphConnector(fx.ctx, {
    mail: undefined as never, capture: fx.capture, origin: () => 'https://hub.example.test', secrets, fetch: fake.fetch, endpoints: MICROSOFT_GRAPH_ENDPOINTS, markSecretExpected: () => undefined,
    sleep: () => Promise.resolve(), random: () => 0,
  });
  const enqueue = (input: EnqueueInput): { id: string; created: boolean } => { queued.push(input); return { id: `job-${queued.length}`, created: true }; };
  const makeService = (): ImportRunService => createImportRunService({ ...fx.ctx, now }, {
    items: fx.items, collections: fx.collections, tags: fx.tags, attachments: fx.attachments, docs: fx.docs, blobs: fx.blobs, registry,
    workers: options.workers ?? inProcessImportWorkers(registry), workDir: `${fx.paths.workersDir}/import`, enqueue,
    graph: { access: connector.importAccess, tuning: { sleep, random: () => 0, ...(({ batchMax: _b, hooks: _h, workers: _w, ...rest }) => rest)(options) } },
    ...(options.batchMax === undefined ? {} : { batchMax: options.batchMax }), ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
  });
  let service = makeService();

  const rig = {
    fx, fake, secrets, connector, queued, sleeps, registry, now,
    get service(): ImportRunService { return service; },
    advance(ms: number): void { clock += ms; },
    /** A new service over the same database, as after a Hub restart (the queued jobs of the old one are lost; `recover` queues what was in flight). */
    restart(): ImportRunService { queued.length = 0; consumed.clear(); service = makeService(); service.recover(); return service; },
    async link(kind: 'work' | 'personal' = 'work', teams = true): Promise<string> {
      fake.tenantId = kind === 'work' ? FAKE_WORK_TENANT : GRAPH_CONSUMER_TENANT_ID;
      const started = connector.startConsent(
        kind === 'work' ? { clientId: CLIENT_ID, authority: 'organizations', acknowledgedEmployerPolicy: true, teams } : { clientId: CLIENT_ID, authority: 'consumers' },
        { kind: 'owner', id: 'owner-1' },
      );
      const state = new URL(started.authorizationUrl).searchParams.get('state')!;
      const outcome = await connector.authorizations.handleCallback({ state, code: 'code-ok', error: undefined });
      if (outcome.result !== 'authorized') throw new Error('The fake account did not link.');
      return connector.consentStatus(started.pendingId).connectionId!;
    },
    /** Runs the queued jobs (oldest first, each once) until none is due or `max` ran. Returns how many ran. A job queued for later (`runAfter`) waits until the clock reaches it when `wait` is true. */
    async drain(max = 400, wait = true): Promise<number> {
      let ran = 0;
      while (ran < max) {
        const index = queued.findIndex((_, i) => !consumed.has(i));
        if (index < 0) break;
        const job = queued[index]!;
        if (job.runAfter !== undefined && job.runAfter > clock) {
          if (!wait) break;
          clock = job.runAfter;
        }
        consumed.add(index);
        ran += 1;
        const payload = job.payload;
        if (job.kind === 'import.graph-fetch') await service.runGraphFetch(payload, 1);
        else if (job.kind === 'import.parse') await service.runParse(payload, 1);
        else if (job.kind === 'import.commit') await service.runCommit(payload, 1);
      }
      return ran;
    },
    async createRun(connectionId: string, sourceKind: 'onenote' | 'teams', includeInk = false): Promise<string> {
      const run = service.createGraph({ connectionId, sourceKind, includeInk }, OWNER);
      return run.id;
    },
    /** Create, list, fetch and parse a Graph run to its normal preview. */
    async runToPreview(connectionId: string, sourceKind: 'onenote' | 'teams'): Promise<string> {
      const id = await rig.createRun(connectionId, sourceKind);
      await rig.drain();
      const preview = service.preview(id);
      service.fetchGraph(id, { digest: preview.digest }, OWNER);
      await rig.drain();
      return id;
    },
    async commitRun(id: string): Promise<void> {
      const digest = service.preview(id).digest;
      service.startCommit(id, digest, OWNER);
      await rig.drain();
    },
    run: (id: string) => service.get(id)!,
    owner: OWNER,
    textOf: (itemId: string): string => noteStateToMarkdown(fx.docs.getState(itemId).state),
    itemByTitle: (title: string) => fx.rows('SELECT id, type, title FROM items WHERE title = ?', title)[0] as { id: string; type: string; title: string },
    collectionNames: (): string[] => (fx.rows('SELECT name FROM collections ORDER BY name') as Array<{ name: string }>).map((r) => r.name),
    titles: () => (fx.rows('SELECT title FROM items ORDER BY title') as Array<{ title: string }>).map((r) => r.title),
    close: () => fx.close(),
  };
  return rig;
}

export type GraphRig = ReturnType<typeof graphRig>;
