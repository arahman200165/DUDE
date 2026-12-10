import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { SaveSphereImportGraphPause, SaveSphereImportGraphStatus, SaveSphereImportRunFailure } from '@dude-devtools/contracts/hub';
import type { BlobStore } from '../../../blobs/blob-store.js';
import { addBlobRef, recordBlob, removeOwnerBlobRefs } from '../../../blobs/registry.js';
import type { EnqueueInput } from '../../../queue/job-queue.js';
import { commit, iso } from '../../context.js';
import type { SaveSphereContext } from '../../context.js';
import { GraphApiError } from '../../mail/graph/graph-client.js';
import type { GraphClient } from '../../mail/graph/graph-client.js';
import { GraphImportAccessError } from '../../mail/graph/graph-connector.js';
import type { GraphImportAccess } from '../../mail/graph/graph-connector.js';
import { IMPORT_ARCHIVE_BLOB_OWNER } from '../import-staging.js';
import { createGraphImportStore } from './graph-import-store.js';
import type { GraphItemRow, GraphRunRow } from './graph-import-store.js';
import { resourceIdsIn } from './onenote-html.js';
import { SNAPSHOT_MANIFEST_PATH, SNAPSHOT_MESSAGES_PATH, SNAPSHOT_VERSION, snapshotInkPath, snapshotPagePath, snapshotResourcePath } from './graph-snapshot.js';
import type { SnapshotManifest, SnapshotMessage, SnapshotPage } from './graph-snapshot.js';
import { SNAPSHOT_MAX_BYTES, writeSnapshotZip } from './graph-snapshot-writer.js';
import type { SnapshotEntry } from './graph-snapshot-writer.js';
import { GraphThrottle, HOUR_MS, ONENOTE_MIN_GAP_MS, TEAMS_MIN_GAP_MS, backoffDelayMs, createPacer, estimateFetch } from './graph-throttle.js';

/**
 * The Graph import engine (32-SS3, Milestone 918, PD-197 importers 3 and 5, PD-192, PD-193): the network half of the OneNote and Teams importers. It runs in the Hub, in the `import.graph-fetch` queue job,
 * as BOUNDED SLICES that queue themselves again (so a Hub restart, a cancel or a throttle wait never depends on a long-lived request), and it only ever READS through Graph with the delegated token the M908
 * connection holds. The state of a run lives in the Graph tables of migration 0025, so a slice always resumes from the database.
 *
 * - **Listing** (phase `listing`): notebooks, section groups, sections and pages (`@odata.nextLink` paging), or for Teams the self-chat. It ends in phase `listed` (a `previewed` run with a listing digest):
 *   counts and an estimate, no content fetched. A page whose last-modified time matches the one a COMMITTED earlier import recorded is `skipped: unchanged` and never fetched again.
 * - **Fetching** (phase `fetching`, started by the owner): page HTML, then each resource the HTML names, request by request, every request paced by the pure limiter (`graph-throttle.ts`: 120 a minute, 400 an
 *   hour, a minimum gap, jitter; its ledger is persisted per connection so a restart never bursts). The progress of a page is persisted after every request. A 429 or an outage backs the whole run off
 *   exponentially (30 s up to 30 min, jittered: Graph sends no `Retry-After`); eight in a row pause the run (`unavailable`) until the owner resumes. A refused grant pauses it with the closed reason.
 *   Raw content is held as blobs under an `import-graph-raw` reference of the run, never in a log or an audit row.
 * - **Handing over** (phase `fetched`): the fetched content is assembled into a snapshot ZIP (`graph-snapshot.ts`) that becomes the run's archive, and `import.parse` reads it with the `onenote` or `teams`
 *   importer in the memory-limited worker, like any import: validation, digest, preview and the idempotent commit are the framework's.
 *
 * Nothing here logs or audits content: a run id, a closed code or a count.
 */
export const IMPORT_GRAPH_RAW_BLOB_OWNER = 'import-graph-raw';
export const GRAPH_SLICE_BUDGET_MS = 4 * 60_000;
export const GRAPH_MAX_INLINE_WAIT_MS = 20_000;
export const GRAPH_BACKOFF_PAUSE_AFTER = 8;
export const GRAPH_ITEMS_MAX = 60_000;
export const GRAPH_MESSAGES_MAX = 50_000;
export const GRAPH_MESSAGES_BYTES_MAX = 128 * 1024 * 1024;
const MESSAGE_CONTENT_MAX = 64 * 1024;

export interface GraphEngineDeps {
  ctx: SaveSphereContext;
  access: GraphImportAccess;
  blobs: Pick<BlobStore, 'put' | 'open'>;
  workDir: string;
  /** The durable queue (`import.graph-fetch`). */
  enqueue: (input: EnqueueInput) => void;
  /** The run service's closed failure of a run (drops its staging and archive reference, audits). */
  fail: (runId: string, code: SaveSphereImportRunFailure) => void;
  /** Queue the parse of a run whose snapshot was just attached. */
  enqueueParse: (runId: string) => void;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  sliceBudgetMs?: number;
  maxInlineWaitMs?: number;
  /** Specs: stop a slice after this many Graph requests (a restart in the middle of a run). */
  maxRequestsPerSlice?: number;
  maxAttempts: number;
  jobKind: string;
}

type Outcome =
  | { kind: 'again'; at: number }
  | { kind: 'paused'; reason: SaveSphereImportGraphPause }
  | { kind: 'failed'; code: SaveSphereImportRunFailure }
  | { kind: 'listed' }
  | { kind: 'assemble' }
  | { kind: 'stopped' };

interface ResourcePayload { id: string; state: 'todo' | 'done' | 'missing'; sha?: string; size?: number; type?: string | null }
interface PagePayload { html?: string; ink?: string; res?: ResourcePayload[] }

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');
const jsonOf = <T>(text: string | null): T | null => { if (text === null) return null; try { return JSON.parse(text) as T; } catch { return null; } };
const cursorParts = (cursor: string | null): { stage: string; link: string | undefined } => {
  if (cursor === null) return { stage: '', link: undefined };
  const colon = cursor.indexOf(':');
  const link = cursor.slice(colon + 1);
  return { stage: cursor.slice(0, colon), link: link.length === 0 ? undefined : link };
};

/** Hooks the run service provides for the transitions that touch the `import_runs` rows it owns. */
export interface GraphJobHooks { listed: (runId: string, digest: string) => void }

export function createGraphImportEngine(deps: GraphEngineDeps) {
  const { ctx } = deps;
  const { db } = ctx;
  const store = createGraphImportStore(db);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const random = deps.random ?? Math.random;
  const budgetMs = deps.sliceBudgetMs ?? GRAPH_SLICE_BUDGET_MS;
  const inlineWaitMs = deps.maxInlineWaitMs ?? GRAPH_MAX_INLINE_WAIT_MS;
  const at = (): string => iso(ctx.now());

  /** Queues the next slice of a run: the slice number is bumped by compare-and-set, so only one chain of jobs is ever live (an older job finds its number stale and does nothing). */
  function nextSlice(runId: string, expected: number, runAfter: number): boolean {
    const changed = db.prepare('UPDATE import_graph_runs SET slice = slice + 1, updated_at = ? WHERE run_id = ? AND slice = ?').run(at(), runId, expected);
    if (Number(changed.changes) === 0) return false;
    try {
      deps.enqueue({ kind: deps.jobKind, payload: { runId, slice: expected + 1 }, idempotencyKey: `${deps.jobKind}:${runId}:${expected + 1}`, maxAttempts: deps.maxAttempts, runAfter });
    } catch { /* recover() queues it again */ }
    return true;
  }

  /** Starts (or restarts) the chain of a run now. Used by create, resume and the sweep. */
  function kick(runId: string): void {
    const run = store.getRun(runId);
    if (run === undefined) return;
    nextSlice(runId, run.slice, 0);
  }

  async function storeRaw(runId: string, bytes: Uint8Array): Promise<{ sha256: string; size: number }> {
    const put = await deps.blobs.put(bytes);
    commit(ctx, () => {
      recordBlob(db, { sha256: put.sha256, size: put.size, now: ctx.now(), created: put.created });
      // A run cancelled while this request was in flight holds nothing: the blob stays unreferenced and the garbage collector takes it.
      if (store.runState(runId) === 'staged') addBlobRef(db, { sha256: put.sha256, ownerKind: IMPORT_GRAPH_RAW_BLOB_OWNER, ownerId: runId, now: ctx.now() });
    });
    return { sha256: put.sha256, size: put.size };
  }

  const rawBytes = (runId: string): number => Number((db.prepare(
    'SELECT COALESCE(SUM(b.size), 0) AS n FROM blob_refs r JOIN blobs b ON b.sha256 = r.blob_sha256 WHERE r.owner_kind = ? AND r.owner_id = ?',
  ).get(IMPORT_GRAPH_RAW_BLOB_OWNER, runId) as { n: number }).n);

  // ---- the slice ------------------------------------------------------------------------------------------------------------------------------------------
  async function slice(run: GraphRunRow, signal: AbortSignal | undefined): Promise<Outcome> {
    const started = ctx.now();
    const throttle = new GraphThrottle({ now: ctx.now, random, minGapMs: run.kind === 'teams' ? TEAMS_MIN_GAP_MS : ONENOTE_MIN_GAP_MS }, store.ledger(run.connectionId, started - HOUR_MS));
    const pacer = createPacer({ throttle, now: ctx.now, sleep, maxInlineWaitMs: inlineWaitMs, persist: (instant) => store.recordRequest(run.connectionId, instant) });
    let client: GraphClient;
    try {
      client = await deps.access.open(run.connectionId, { wrapFetch: pacer.fetch, maxRetries: 0 });
    } catch (error) {
      return accessOutcome(error);
    }
    let backoffCleared = run.backoffStep === 0;
    const live = (): boolean => signal?.aborted !== true && store.runState(run.runId) === 'staged' && store.getRun(run.runId)?.phase === run.phase;
    const budget = (): Outcome | null => {
      if (deps.maxRequestsPerSlice !== undefined && pacer.sent() >= deps.maxRequestsPerSlice) return { kind: 'again', at: 0 };
      return ctx.now() - started >= budgetMs ? { kind: 'again', at: 0 } : null;
    };
    const ok = (): void => {
      if (!backoffCleared) { store.updateRun(run.runId, { backoffStep: 0, nextAttemptAt: 0 }, at()); backoffCleared = true; }
    };
    try {
      for (;;) {
        if (!live()) return { kind: 'stopped' };
        const pause = budget();
        if (pause !== null) return pause;
        const current = store.getRun(run.runId)!;
        let step: Outcome | null;
        if (run.phase === 'listing') step = run.kind === 'teams' ? await listTeams(client, current) : await listOneNote(client, current);
        else step = run.kind === 'teams' ? await fetchTeams(client, current) : await fetchPage(client, current);
        ok();
        if (step !== null) return step;
      }
    } catch (error) {
      return errorOutcome(error, store.getRun(run.runId) ?? run, pacer.yielded());
    } finally {
      const sent = pacer.sent();
      if (sent > 0) store.addRequests(run.runId, sent);
      store.pruneLedger(ctx.now() - HOUR_MS);
    }
  }

  function accessOutcome(error: unknown): Outcome {
    if (error instanceof GraphImportAccessError) {
      if (error.kind === 'connection-missing') return { kind: 'failed', code: 'graph-connection-missing' };
      return { kind: 'paused', reason: error.kind };
    }
    throw error;
  }

  function errorOutcome(error: unknown, run: GraphRunRow, yielded: number | null): Outcome {
    if (yielded !== null) return { kind: 'again', at: ctx.now() + yielded };
    if (error instanceof GraphImportAccessError) return accessOutcome(error);
    if (error instanceof GraphApiError) {
      if (error.kind === 'unauthorized') return { kind: 'paused', reason: 'reauthorize-needed' };
      if (error.kind === 'forbidden') return { kind: 'failed', code: 'graph-denied' };
      const step = run.backoffStep + 1;
      if (step >= GRAPH_BACKOFF_PAUSE_AFTER) return { kind: 'paused', reason: 'unavailable' };
      const resumeAt = ctx.now() + backoffDelayMs(run.backoffStep, random);
      store.updateRun(run.runId, { backoffStep: step, nextAttemptAt: resumeAt }, at());
      return { kind: 'again', at: resumeAt };
    }
    throw error;
  }

  /** Per-item failures that are the item's, not the run's: gone, forbidden, too large, malformed. */
  const itemFailure = (error: unknown): string | null => {
    if (!(error instanceof GraphApiError)) return null;
    if (error.kind === 'not-found' || error.kind === 'gone') return 'gone';
    if (error.kind === 'forbidden') return 'forbidden';
    if (error.kind === 'too-large') return 'too-large';
    if (error.kind === 'invalid-response' || error.kind === 'refused') return 'unreadable';
    return null;
  };

  // ---- listing --------------------------------------------------------------------------------------------------------------------------------------------
  async function listOneNote(client: GraphClient, run: GraphRunRow): Promise<Outcome | null> {
    const cursor = run.fetchCursor;
    if (cursor === null || cursor.startsWith('n:')) {
      let page;
      try { page = await client.listNotebooks(cursorParts(cursor).link); } catch (error) { if (error instanceof GraphApiError && error.kind === 'forbidden') return { kind: 'failed', code: 'graph-denied' }; throw error; }
      commit(ctx, () => {
        store.addItems(run.runId, page.items.map((n) => ({ kind: 'notebook' as const, remoteId: n.id, title: n.name, path: [n.name || 'Notebook'] })));
        store.updateRun(run.runId, { fetchCursor: page.nextLink === null ? 'done' : `n:${page.nextLink}` }, at());
      });
      return null;
    }
    const container = store.nextContainer(run.runId);
    if (container === undefined) return { kind: 'listed' };
    if (store.counts(run.runId).pages > GRAPH_ITEMS_MAX) {
      commit(ctx, () => { db.prepare("UPDATE import_graph_items SET state = 'skipped', detail = 'too-many-items' WHERE run_id = ? AND kind IN ('notebook', 'group', 'section') AND state = 'todo'").run(run.runId); });
      return null;
    }
    const { stage, link } = cursorParts(container.cursor);
    const done = (): void => { store.updateItem(run.runId, container.ordinal, { state: 'done', cursor: null }); };
    try {
      if (container.kind === 'section') {
        const page = await client.listPages(container.remoteId, stage === 'p' ? link : undefined);
        commit(ctx, () => {
          store.addItems(run.runId, page.items.map((p) => ({ kind: 'page' as const, remoteId: p.id, title: p.title, path: container.path, version: p.modifiedAt })));
          if (page.nextLink === null) done(); else store.updateItem(run.runId, container.ordinal, { cursor: `p:${page.nextLink}` });
        });
        return null;
      }
      const parent = { kind: container.kind as 'notebook' | 'group', id: container.remoteId };
      if (stage !== 's') {
        const page = await client.listSectionGroups(parent, stage === 'g' ? link : undefined);
        commit(ctx, () => {
          store.addItems(run.runId, page.items.map((g) => ({ kind: 'group' as const, remoteId: g.id, title: g.name, path: [...container.path, g.name || 'Section group'] })));
          store.updateItem(run.runId, container.ordinal, { cursor: page.nextLink === null ? 's:' : `g:${page.nextLink}` });
        });
        return null;
      }
      const page = await client.listSections(parent, link);
      commit(ctx, () => {
        store.addItems(run.runId, page.items.map((x) => ({ kind: 'section' as const, remoteId: x.id, title: x.name, path: [...container.path, x.name || 'Section'] })));
        if (page.nextLink === null) done(); else store.updateItem(run.runId, container.ordinal, { cursor: `s:${page.nextLink}` });
      });
      return null;
    } catch (error) {
      const why = itemFailure(error);
      if (why === null) throw error;
      commit(ctx, () => { store.updateItem(run.runId, container.ordinal, { state: 'failed', detail: why }); });
      return null;
    }
  }

  async function listTeams(client: GraphClient, run: GraphRunRow): Promise<Outcome | null> {
    let chatId: string | null;
    try {
      const me = await client.getMe();
      chatId = (await client.findSelfChat(me.id))?.id ?? null;
    } catch (error) {
      if (error instanceof GraphApiError && error.kind === 'forbidden') return { kind: 'failed', code: 'graph-denied' };
      if (error instanceof GraphApiError && error.kind === 'not-found') return { kind: 'failed', code: 'graph-chat-not-found' };
      throw error;
    }
    if (chatId === null) return { kind: 'failed', code: 'graph-chat-not-found' };
    store.updateRun(run.runId, { chatId: chatId.slice(0, 256) }, at());
    return { kind: 'listed' };
  }

  // ---- fetching -------------------------------------------------------------------------------------------------------------------------------------------
  async function fetchPage(client: GraphClient, run: GraphRunRow): Promise<Outcome | null> {
    if (rawBytes(run.runId) > SNAPSHOT_MAX_BYTES) {
      commit(ctx, () => { db.prepare("UPDATE import_graph_items SET state = 'skipped', detail = 'size-cap' WHERE run_id = ? AND kind = 'page' AND state = 'todo'").run(run.runId); });
    }
    const item = store.nextPage(run.runId);
    if (item === undefined) return { kind: 'assemble' };
    const payload: PagePayload = jsonOf<PagePayload>(item.payload) ?? {};
    const persist = (): void => { store.updateItem(run.runId, item.ordinal, { payload: JSON.stringify(payload) }); };
    try {
      if (payload.html === undefined) {
        const content = await client.getPageContent(item.remoteId, { includeInk: run.includeInk });
        const html = await storeRaw(run.runId, Buffer.from(content.html, 'utf8'));
        payload.html = html.sha256;
        if (content.ink !== null && content.ink.length > 0) payload.ink = (await storeRaw(run.runId, content.ink)).sha256;
        payload.res = resourceIdsIn(content.html).map((id) => ({ id, state: 'todo' as const }));
        persist();
        return null;
      }
      const next = (payload.res ?? []).find((r) => r.state === 'todo');
      if (next === undefined) {
        commit(ctx, () => { store.updateItem(run.runId, item.ordinal, { state: 'done', payload: JSON.stringify(payload) }); });
        return null;
      }
      try {
        const resource = await client.getNoteResource(next.id);
        const stored = await storeRaw(run.runId, resource.bytes);
        next.state = 'done'; next.sha = stored.sha256; next.size = stored.size; next.type = resource.mediaType;
      } catch (error) {
        // A picture that is gone or too large does not fail the page: the page says "(attachment missing)".
        if (itemFailure(error) === null) throw error;
        next.state = 'missing';
      }
      persist();
      return null;
    } catch (error) {
      const why = itemFailure(error);
      if (why === null) throw error;
      commit(ctx, () => { store.updateItem(run.runId, item.ordinal, { state: 'failed', detail: `page-${why}`.slice(0, 40) }); });
      return null;
    }
  }

  async function fetchTeams(client: GraphClient, run: GraphRunRow): Promise<Outcome | null> {
    if (run.chatId === null) return { kind: 'failed', code: 'graph-chat-not-found' };
    if (run.fetchCursor === 'done') return { kind: 'assemble' };
    const counts = store.counts(run.runId);
    const held = Number((db.prepare("SELECT COALESCE(SUM(length(payload)), 0) AS n FROM import_graph_items WHERE run_id = ? AND kind = 'message'").get(run.runId) as { n: number }).n);
    if (counts.messages >= GRAPH_MESSAGES_MAX || held >= GRAPH_MESSAGES_BYTES_MAX) { store.updateRun(run.runId, { fetchCursor: 'done' }, at()); return { kind: 'assemble' }; }
    let page;
    try {
      page = await client.chatMessagesPage({ chatId: run.chatId, ...(run.fetchCursor === null ? {} : { link: run.fetchCursor }), pageSize: 50 });
    } catch (error) {
      if (error instanceof GraphApiError && error.kind === 'forbidden') return { kind: 'failed', code: 'graph-denied' };
      if (error instanceof GraphApiError && error.kind === 'not-found') return { kind: 'failed', code: 'graph-chat-not-found' };
      throw error;
    }
    commit(ctx, () => {
      store.addItems(run.runId, page.items.filter((m) => m.messageType === 'message' && !m.deleted && m.content.trim().length > 0).map((m) => ({
        kind: 'message' as const, remoteId: m.id, title: '',
        payload: JSON.stringify({ at: m.createdAt ?? m.modifiedAt, contentType: m.contentType, content: m.content.slice(0, MESSAGE_CONTENT_MAX), attachments: m.attachments ?? [] }),
      })));
      store.updateRun(run.runId, { fetchCursor: page.nextLink === null ? 'done' : page.nextLink }, at());
    });
    return page.nextLink === null ? { kind: 'assemble' } : null;
  }

  // ---- the hand-over ----------------------------------------------------------------------------------------------------------------------------------------
  const pageState = (item: GraphItemRow): SnapshotPage['state'] => (item.state === 'done' ? 'fetched' : item.state === 'failed' ? 'failed' : item.state === 'skipped' && item.detail === 'unchanged' ? 'unchanged' : 'not-fetched');

  async function assemble(run: GraphRunRow): Promise<void> {
    await mkdir(deps.workDir, { recursive: true });
    const dir = await mkdtemp(path.join(deps.workDir, 'g-'));
    try {
      const target = path.join(dir, 'snapshot.zip');
      const info = deps.access.describe(run.connectionId);
      const accountRef = sha256Hex(info?.accountHash ?? run.connectionId).slice(0, 32);
      const manifest: SnapshotManifest = { v: SNAPSHOT_VERSION, kind: run.kind, account: run.accountKind, accountRef };
      const pagePayloads = new Map<number, PagePayload>();
      let messages: SnapshotMessage[] = [];
      if (run.kind === 'onenote') {
        manifest.pages = store.pages(run.runId).map((item) => {
          const payload = jsonOf<PagePayload>(item.payload) ?? {};
          pagePayloads.set(item.ordinal, payload);
          const state = pageState(item);
          const resources = (payload.res ?? []).filter((r) => r.state === 'done' && r.sha !== undefined).map((r, k) => ({ id: r.id, file: snapshotResourcePath(item.ordinal, k), size: r.size ?? 0, sha256: r.sha as string, mediaType: r.type ?? null }));
          return {
            n: item.ordinal, id: item.remoteId, title: item.title, path: item.path, created: null, modified: item.version, state,
            ...(state === 'failed' && item.detail !== null ? { detail: item.detail } : {}),
            ...(state === 'fetched' ? { resources, missingResources: (payload.res ?? []).filter((r) => r.state === 'missing').length } : {}),
          };
        });
      } else {
        type Body = { at: string | null; contentType: 'text' | 'html'; content: string; attachments: Array<{ name: string; url: string | null }> };
        const live: Array<{ row: GraphItemRow; body: Body }> = [];
        for (const row of store.messages(run.runId)) {
          const body = jsonOf<Body>(row.payload);
          if (body !== null) live.push({ row, body });
        }
        // The walk is newest first; the note is oldest first (ties keep the opposite of the walk order).
        live.sort((a, b) => ((a.body.at ?? '') < (b.body.at ?? '') ? -1 : (a.body.at ?? '') > (b.body.at ?? '') ? 1 : b.row.ordinal - a.row.ordinal));
        messages = live.map((m) => ({ id: m.row.remoteId, at: m.body.at, contentType: m.body.contentType, content: m.body.content, attachments: m.body.attachments }));
        manifest.messages = messages.length;
      }
      async function* entries(): AsyncGenerator<SnapshotEntry> {
        yield { name: SNAPSHOT_MANIFEST_PATH, compress: true, data: Buffer.from(JSON.stringify(manifest), 'utf8') };
        if (run.kind === 'teams') { yield { name: SNAPSHOT_MESSAGES_PATH, compress: true, data: Buffer.from(JSON.stringify(messages), 'utf8') }; return; }
        for (const page of manifest.pages ?? []) {
          if (page.state !== 'fetched') continue;
          const payload = pagePayloads.get(page.n);
          if (payload?.html === undefined) continue;
          for (const resource of page.resources ?? []) yield { name: resource.file, compress: false, data: await deps.blobs.open(resource.sha256) };
          if (payload.ink !== undefined) yield { name: snapshotInkPath(page.n), compress: true, data: await deps.blobs.open(payload.ink) };
          yield { name: snapshotPagePath(page.n), compress: true, data: await deps.blobs.open(payload.html) };
        }
      }
      await writeSnapshotZip(target, entries());
      const size = (await stat(target)).size;
      const put = await deps.blobs.put(createReadStream(target));
      commit(ctx, () => {
        if (store.runState(run.runId) !== 'staged' || store.getRun(run.runId)?.phase !== 'fetching') return;
        recordBlob(db, { sha256: put.sha256, size: put.size, now: ctx.now(), created: put.created });
        addBlobRef(db, { sha256: put.sha256, ownerKind: IMPORT_ARCHIVE_BLOB_OWNER, ownerId: run.runId, now: ctx.now() });
        db.prepare('UPDATE import_runs SET archive_sha256 = ?, archive_size = ?, updated_at = ? WHERE id = ?').run(put.sha256, size, at(), run.runId);
        store.updateRun(run.runId, { phase: 'fetched', fetchCursor: null, nextAttemptAt: 0, backoffStep: 0 }, at());
        store.clearPayloads(run.runId);
        removeOwnerBlobRefs(db, IMPORT_GRAPH_RAW_BLOB_OWNER, run.runId, ctx.now());
      });
      if (store.getRun(run.runId)?.phase === 'fetched') deps.enqueueParse(run.runId);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // ---- the listing's digest and the status ---------------------------------------------------------------------------------------------------------------------
  function listedDigest(run: GraphRunRow): string {
    const hash = createHash('sha256');
    hash.update(`${run.kind}:${run.accountKind}:${run.chatId === null ? '' : sha256Hex(run.chatId)}|`);
    for (const item of store.pages(run.runId)) hash.update(`${item.remoteId}:${item.version ?? ''}:${item.state}|`);
    const c = store.counts(run.runId);
    hash.update(`${c.notebooks}:${c.sections}:${c.pages}`);
    return hash.digest('hex');
  }

  function status(runId: string): SaveSphereImportGraphStatus | undefined {
    const run = store.getRun(runId);
    if (run === undefined) return undefined;
    const c = store.counts(runId);
    const teams = run.kind === 'teams';
    const estimate = teams ? { requests: null, minutes: null } : estimateFetch(c.pagesTodo);
    return {
      phase: run.phase, account: run.accountKind, includeInk: run.includeInk,
      listed: { notebooks: c.notebooks, sections: c.sections, pages: c.pages, chat: run.chatId !== null },
      fetched: teams ? c.messages : c.pagesDone, remaining: teams ? 0 : c.pagesTodo, failed: c.pagesFailed, unchanged: c.pagesUnchanged, requests: run.requests,
      estimate, paused: run.paused, backoffUntil: run.nextAttemptAt > ctx.now() ? iso(run.nextAttemptAt) : null,
    };
  }

  // ---- the job --------------------------------------------------------------------------------------------------------------------------------------------
  async function runJob(payload: unknown, attempt: number, hooks: GraphJobHooks, signal?: AbortSignal): Promise<{ summary: string; data?: Record<string, unknown> }> {
    const body = typeof payload === 'object' && payload !== null ? (payload as { runId?: unknown; slice?: unknown }) : {};
    const runId = typeof body.runId === 'string' && body.runId.length > 0 && body.runId.length <= 64 ? body.runId : null;
    if (runId === null) throw new Error('The import job has no run id.');
    const run = store.getRun(runId);
    if (run === undefined) return { summary: 'That import no longer exists.' };
    if (store.runState(runId) !== 'staged') return { summary: 'That import is not fetching.' };
    if ((run.phase !== 'listing' && run.phase !== 'fetching') || run.paused !== null) return { summary: 'That import is waiting.' };
    if (body.slice !== run.slice) return { summary: 'A newer slice is queued.' };
    if (run.nextAttemptAt > ctx.now()) { nextSlice(runId, run.slice, run.nextAttemptAt); return { summary: 'Waiting to try again.' }; }
    let outcome: Outcome;
    try {
      outcome = await slice(run, signal);
    } catch (error) {
      if (signal?.aborted === true || attempt < deps.maxAttempts) throw error;
      deps.fail(runId, 'graph-fetch-failed');
      return { summary: 'The fetch failed.' };
    }
    switch (outcome.kind) {
      case 'stopped': return { summary: 'The fetch stopped.' };
      case 'again': nextSlice(runId, run.slice, outcome.at); return { summary: 'Continuing.' };
      case 'paused': {
        const reason = outcome.reason;
        commit(ctx, () => { store.updateRun(runId, { paused: reason, nextAttemptAt: 0, backoffStep: 0 }, at()); });
        return { summary: 'The fetch is paused.', data: { reason } };
      }
      case 'failed': deps.fail(runId, outcome.code); return { summary: 'The fetch failed.', data: { reason: outcome.code } };
      case 'listed': {
        const fresh = store.getRun(runId)!;
        commit(ctx, () => {
          if (fresh.kind === 'onenote') store.markUnchanged(runId, fresh.kind);
          store.updateRun(runId, { phase: 'listed', fetchCursor: null }, at());
        });
        hooks.listed(runId, listedDigest(store.getRun(runId)!));
        return { summary: 'Listed.' };
      }
      case 'assemble':
        try { await assemble(store.getRun(runId) ?? run); } catch (error) {
          if (signal?.aborted === true || attempt < deps.maxAttempts) throw error;
          deps.fail(runId, 'graph-fetch-failed');
          return { summary: 'The fetch failed.' };
        }
        return { summary: 'Fetched.' };
    }
  }

  // ---- what the run service calls -------------------------------------------------------------------------------------------------------------------------
  return {
    store, status, runJob, kick, rawBytes,
    describe: (connectionId: string) => deps.access.describe(connectionId),
    /** Creates the Graph rows of a new run (the run service inserted `import_runs`). */
    insert: (row: Parameters<typeof store.insertRun>[0]): void => { store.insertRun(row, at()); },
    /** The owner started or resumed the fetch: clears a pause and a backoff and queues a slice now. */
    start(runId: string): void {
      const run = store.getRun(runId);
      if (run === undefined) return;
      commit(ctx, () => {
        store.updateRun(runId, { phase: 'fetching', paused: null, nextAttemptAt: 0, backoffStep: 0, ...(run.phase === 'listed' ? { fetchCursor: null } : {}) }, at());
        if (run.phase === 'listed' && run.kind === 'onenote') store.markUnchanged(runId, run.kind);
        db.prepare("UPDATE import_runs SET state = 'staged', updated_at = ? WHERE id = ?").run(at(), runId);
      });
      kick(runId);
    },
    /** The owner stops fetching and goes on with what was fetched: every page still to fetch is `not fetched yet`. */
    finishNow(runId: string): void {
      commit(ctx, () => {
        db.prepare("UPDATE import_graph_items SET state = 'skipped', detail = 'not-fetched' WHERE run_id = ? AND kind = 'page' AND state = 'todo'").run(runId);
        store.updateRun(runId, { fetchCursor: 'done', paused: null, nextAttemptAt: 0, backoffStep: 0 }, at());
      });
    },
    /** Drops what a Graph run holds that is not the import's own history: its raw blob references and its work list (call inside a transaction). */
    drop(runId: string): void {
      removeOwnerBlobRefs(db, IMPORT_GRAPH_RAW_BLOB_OWNER, runId, ctx.now());
      store.deleteItems(runId);
      store.deleteRun(runId);
    },
    /** Called inside `finishCommit` while the staged rows still exist. */
    recordVersions(runId: string, sourceKind: string): void { store.recordVersions(runId, sourceKind, at()); },
    /** The runs a restart or the sweep must start again (moving, not paused). */
    movingRuns: (): string[] => store.activeRuns().filter((r) => r.state === 'staged' && r.paused === null).map((r) => r.runId),
  };
}

export type GraphImportEngine = ReturnType<typeof createGraphImportEngine>;
