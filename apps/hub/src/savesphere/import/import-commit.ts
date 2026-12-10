import * as Y from 'yjs';
import { normalizeUrl } from '@dude-devtools/savesphere';
import {
  RESTORE_ORIGIN, RESTORE_TRANSACTION_BYTES, blockIdOf, collectBlocks, contentFragment, createNoteDoc, randomBlockId, restoreAsBatchedForwardEdit,
} from '@dude-devtools/savesphere-doc';
import type { BlobStore } from '../../blobs/blob-store.js';
import { feedBookmark } from '../capture/bookmark-rows.js';
import { SYSTEM_ACTOR, SaveSphereError, commit, iso } from '../context.js';
import type { SaveSphereActor, SaveSphereContext } from '../context.js';
import type { AttachmentsService } from '../attachments-service.js';
import type { CollectionsService } from '../collections-service.js';
import type { DocStore } from '../docs/doc-store.js';
import type { ItemsService } from '../items-service.js';
import type { TagsService } from '../tags-service.js';
import { buildImportBody } from './import-note-build.js';
import type { ImportBody } from './import-note-build.js';
import { STAGED_COLUMNS, getRun } from './import-rows.js';
import type { RunRow, StagedRow } from './import-rows.js';
import type { StagedAttachment } from './import-staging.js';

/**
 * The commit engine of an import run (32-SS3, Milestone 912, PD-197, PD-199, PD-204). Staged items are written to the library in BATCHES: at most `batchMax` items (default 500, the PD-197 ceiling) and
 * at most `batchBytes` of body text per transaction. A batch has two phases. Phase A (async, no transaction) builds every document and stores the text of a too-large item as a blob; phase B is ONE
 * synchronous transaction that writes the items through the ordinary services (so the change feed, audit outbox, search and links see them exactly as if the owner made them), each item inside its own
 * SAVEPOINT so one bad item is recorded as `failed` and never takes its batch down.
 *
 * - **Idempotent.** `import_sources` remembers (source kind, source id) -> item and the hash of the content imported. The same hash is `unchanged` (nothing is written); a different hash makes a NEW
 *   VERSION of the existing item as a forward edit (the history restore's batched edit, so the document's own history keeps both) and adds what is new (tags, attachments); an item the owner trashed is
 *   skipped, never resurrected; an item that was purged is forgotten and created again.
 * - **Resumable and cancellable.** `commit_cursor` is the ordinal of the last staged item a finished batch handled and moves in the same transaction as the batch, so a crashed or aborted commit
 *   resumes exactly after it. Cancelling flips the run's state; the loop checks it before every batch and again just before each batch's transaction, and a batch is atomic.
 * - **PD-204.** A note whose Markdown is over 2 MiB, or whose built state would pass 3.5 MiB, is stored as a `file` item whose original is the text, and listed in the report as too large for a note.
 * - **Placement.** Items go to ONE collection per run ("Import: <source> <date>"), under it the importer's folders, and carry the source tag; they skip the inbox.
 */
export interface ImportCommitDeps {
  ctx: SaveSphereContext;
  items: Pick<ItemsService, 'createCaptured' | 'get' | 'update' | 'touchContent'>;
  collections: Pick<CollectionsService, 'create'>;
  tags: Pick<TagsService, 'addToItem'>;
  attachments: Pick<AttachmentsService, 'addStoredBlob'>;
  docs: Pick<DocStore, 'importUpdates' | 'applyUpdate' | 'getState' | 'materializer' | 'flushEvents' | 'evict' | 'limits'>;
  blobs: Pick<BlobStore, 'put'>;
  batchMax: number;
  batchBytes: number;
  makeBlockId?: () => string;
  /**
   * Looks for a live item the library ALREADY holds for a staged item that the import memory does not know yet (Milestone 915: a mail thread that arrived through the mail pipeline). It gets the source kind and
   * the staged item's `source_meta` and returns that item's id; the item is then adopted (nothing is written, the memory points at it) instead of a second one being created. Most kinds have none.
   */
  adopt?: (kind: string, sourceMeta: Record<string, unknown> | null) => string | undefined;
  /** Spec seams: called around each batch (a spec cancels a run or throws to simulate a crash). */
  hooks?: { beforeBatch?: (runId: string, batch: number) => void | Promise<void>; afterBatch?: (runId: string, batch: number) => void | Promise<void> };
}

export type CommitLoopResult = 'done' | 'stopped';

interface SourceRow { item_id: string; content_hash: string }

type ItemOutcome =
  | { state: 'created' | 'versioned' | 'unchanged' | 'skipped' | 'failed'; itemId: string | null; detail: string | null; tooLarge: boolean; warnings: string[]; adopted?: true };

interface Plan {
  row: StagedRow;
  tags: string[];
  path: string[];
  attachments: StagedAttachment[];
  body: ImportBody;
  textBlob: { sha256: string; size: number; created: boolean; name: string; mediaType: string } | null;
  known: SourceRow | undefined;
}

const parseList = <T>(json: string): T[] => { try { const v: unknown = JSON.parse(json); return Array.isArray(v) ? (v as T[]) : []; } catch { return []; } };

export const sourceTagOf = (kind: string): string => `imported:${kind}`;

export function runCollectionName(label: string, at: number): string {
  return `Import: ${label} ${iso(at).slice(0, 10)}`;
}

export function createImportCommit(deps: ImportCommitDeps): { run(runId: string, label: string, signal: AbortSignal | undefined): Promise<CommitLoopResult> } {
  const { ctx, docs } = deps;
  const { db } = ctx;
  const actor: SaveSphereActor = SYSTEM_ACTOR;
  const sourceOf = (kind: string, sourceId: string): SourceRow | undefined =>
    db.prepare('SELECT item_id, content_hash FROM import_sources WHERE source_kind = ? AND source_id = ?').get(kind, sourceId) as SourceRow | undefined;

  function ensureRunCollection(run: RunRow, label: string): string {
    if (run.collection_id !== null) return run.collection_id;
    return commit(ctx, () => {
      const fresh = getRun(db, run.id)!;
      if (fresh.collection_id !== null) return fresh.collection_id;
      const created = deps.collections.create({ name: runCollectionName(label, ctx.now()) }, actor);
      db.prepare('UPDATE import_runs SET collection_id = ?, updated_at = ? WHERE id = ?').run(created.id, iso(ctx.now()), run.id);
      return created.id;
    });
  }

  function childCollection(parentId: string, name: string): string {
    const found = db.prepare('SELECT id FROM collections WHERE parent_id = ? AND name = ? AND trashed_at IS NULL ORDER BY sort LIMIT 1').get(parentId, name) as { id: string } | undefined;
    return found?.id ?? deps.collections.create({ name, parentId }, actor).id;
  }

  const leafOf = (rootId: string, path: readonly string[]): string => path.reduce((parent, name) => childCollection(parent, name), rootId);

  /** The block-id factory that gives a rebuilt document the live document's block ids in order (so identical text is an exact no-op on the forward edit). */
  function idsOfLive(itemId: string): (() => string) | undefined {
    try {
      const live = createNoteDoc();
      try {
        Y.applyUpdate(live, docs.getState(itemId).state);
        const liveIds = collectBlocks(contentFragment(live)).map((block) => blockIdOf(block.element)).filter((id): id is string => id !== undefined);
        const taken = new Set(liveIds);
        let next = 0;
        const fresh = deps.makeBlockId ?? randomBlockId;
        return () => {
          if (next < liveIds.length) return liveIds[next++]!;
          let id = fresh();
          while (taken.has(id)) id = fresh();
          return id;
        };
      } finally {
        live.destroy();
      }
    } catch {
      return undefined;
    }
  }

  /** Phase A for one staged row: its document and, for a too-large note, the blob of its text. */
  async function plan(row: StagedRow, kind: string): Promise<Plan> {
    const known = sourceOf(kind, row.source_id);
    const existing = known === undefined ? undefined : deps.items.get(known.item_id);
    const textBody = row.item_type === 'file' || row.body_text === null || row.body_format === null ? null : { format: row.body_format, text: row.body_text };
    const reuse = existing !== undefined && existing.type !== 'file' ? idsOfLive(existing.id) : undefined;
    const body = buildImportBody(textBody, {
      makeId: reuse ?? deps.makeBlockId ?? randomBlockId,
      stateMaxBytes: Math.min(docs.limits.stateBytes, 3.5 * 1024 * 1024),
    });
    let textBlob: Plan['textBlob'] = null;
    if (body.kind === 'file' && textBody !== null) {
      const put = await deps.blobs.put(Buffer.from(textBody.text, 'utf8'));
      textBlob = { sha256: put.sha256, size: put.size, created: put.created, name: `${row.title.length > 0 ? row.title : 'note'}${textBody.format === 'markdown' ? '.md' : '.txt'}`, mediaType: textBody.format === 'markdown' ? 'text/markdown' : 'text/plain' };
    }
    return { row, tags: parseList<string>(row.tags_json), path: parseList<string>(row.collection_path_json), attachments: parseList<StagedAttachment>(row.attachments_json), body, textBlob, known };
  }

  /** The text of an item as a forward edit of its live document. False when nothing changed or the result would pass the state ceiling. */
  function forwardEdit(itemId: string, updates: readonly Uint8Array[]): boolean {
    const live = createNoteDoc();
    const target = createNoteDoc();
    try {
      Y.applyUpdate(live, docs.getState(itemId).state);
      for (const update of updates) Y.applyUpdate(target, update);
      const planned = restoreAsBatched(live, target);
      if (!planned.changed || Y.encodeStateAsUpdate(live).byteLength > docs.limits.stateBytes) return false;
      for (const update of planned.updates) docs.applyUpdate(itemId, update, null, { origin: 'restore' });
      docs.materializer.run(itemId);
      deps.items.touchContent(itemId, actor);
      return true;
    } finally {
      live.destroy();
      target.destroy();
    }
  }

  const attachBlob = (itemId: string, a: { sha256: string; size: number; name: string; mediaType: string; role: 'attachment' | 'original'; created?: boolean; replaceOriginal?: boolean }): boolean => {
    try {
      deps.attachments.addStoredBlob(itemId, { sha256: a.sha256, size: a.size, created: a.created ?? false, name: a.name, mediaType: a.mediaType, role: a.role, ...(a.replaceOriginal === true ? { replaceOriginal: true } : {}) }, actor);
      return true;
    } catch (error) {
      if (error instanceof SaveSphereError && (error.code === 'limit-exceeded' || error.code === 'exists')) return false;
      throw error;
    }
  };

  function create(p: Plan, run: RunRow, rootId: string, at: number): ItemOutcome {
    const { row } = p;
    const warnings: string[] = [];
    const tooLarge = p.body.kind === 'file';
    const type: 'note' | 'bookmark' | 'file' = tooLarge ? 'file' : row.item_type;
    const collectionId = leafOf(rootId, p.path);
    const sourceMeta: Record<string, unknown> = { import: { kind: run.source_kind, sourceId: row.source_id, runId: run.id }, ...(row.source_meta_json === null ? {} : { source: JSON.parse(row.source_meta_json) as unknown }) };
    const item = deps.items.createCaptured({ type, title: row.title, tags: [...p.tags, sourceTagOf(run.source_kind)], collectionIds: [collectionId], sourceMeta }, actor);
    if (type === 'file') {
      const original = tooLarge ? p.textBlob : (p.attachments[0] === undefined ? null : { ...p.attachments[0], created: false });
      if (original === null || !attachBlob(item.id, { ...original, role: 'original' })) throw new SaveSphereError('invalid', 'The file item has no file.');
      if (p.attachments.length > (tooLarge ? 0 : 1)) warnings.push('attachment-skipped');
    } else {
      if (type === 'bookmark') {
        const normalized = row.url === null ? null : normalizeUrl(row.url);
        if (row.url === null || normalized === null) throw new SaveSphereError('invalid', 'The bookmark has no address.');
        db.prepare("INSERT INTO bookmarks(item_id, url, normalized_url, fetch_state) VALUES(?, ?, ?, 'pending')").run(item.id, row.url, normalized);
        feedBookmark(ctx, item.id);
      }
      if (p.body.kind === 'note') docs.importUpdates(item.id, p.body.updates, at);
      for (const attachment of p.attachments) if (!attachBlob(item.id, { ...attachment, role: 'attachment' })) { warnings.push('too-many-attachments'); break; }
      docs.materializer.run(item.id);
    }
    return { state: 'created', itemId: item.id, detail: tooLarge && p.body.kind === 'file' ? p.body.reason : null, tooLarge, warnings };
  }

  function version(p: Plan, run: RunRow, itemId: string): ItemOutcome {
    const { row } = p;
    const item = deps.items.get(itemId);
    const warnings: string[] = [];
    if (item === undefined || item.trashedAt !== null) return { state: 'skipped', itemId, detail: 'item-in-trash', tooLarge: false, warnings: ['item-in-trash'] };
    let changed = false;
    let tooLarge = false;
    let detail: string | null = null;
    if (item.title !== row.title) {
      deps.items.update(itemId, { basedOnRevision: item.revision, patch: { title: row.title } }, actor);
      changed = true;
    }
    const have = new Set(item.tags);
    for (const tag of [...p.tags, sourceTagOf(run.source_kind)]) {
      if (!have.has(tag) && deps.tags.addToItem(itemId, tag, actor).added) changed = true;
    }
    if (item.type === 'file') {
      const next = p.body.kind === 'file' ? p.textBlob : (row.item_type === 'file' && p.attachments[0] !== undefined ? { ...p.attachments[0], created: false } : null);
      if (next !== null) {
        const held = db.prepare("SELECT blob_sha256 FROM attachments WHERE item_id = ? AND role = 'original' AND trashed_at IS NULL").get(itemId) as { blob_sha256: string } | undefined;
        if (held?.blob_sha256 !== next.sha256 && attachBlob(itemId, { ...next, role: 'original', replaceOriginal: true })) changed = true;
      }
      if (p.body.kind === 'file') { tooLarge = true; detail = p.body.reason; }
    } else if (p.body.kind === 'file') {
      // Too large now: the live note is left as it is; the report lists the item.
      tooLarge = true;
      detail = p.body.reason;
      warnings.push('item-too-large');
    } else if (p.body.kind === 'note' && forwardEdit(itemId, p.body.updates)) {
      changed = true;
    }
    if (item.type !== 'file') {
      for (const attachment of p.attachments) {
        const held = db.prepare('SELECT 1 FROM attachments WHERE item_id = ? AND blob_sha256 = ? AND trashed_at IS NULL').get(itemId, attachment.sha256);
        if (held === undefined && attachBlob(itemId, { ...attachment, role: 'attachment' })) changed = true;
      }
    }
    return { state: changed ? 'versioned' : 'unchanged', itemId, detail, tooLarge, warnings };
  }

  function writeOne(p: Plan, run: RunRow, rootId: string, at: number): ItemOutcome {
    const known = p.known ?? sourceOf(run.source_kind, p.row.source_id);
    if (known === undefined) {
      const held = deps.adopt?.(run.source_kind, p.row.source_meta_json === null ? null : (JSON.parse(p.row.source_meta_json) as Record<string, unknown>));
      if (held !== undefined) return { state: 'unchanged', itemId: held, detail: 'already-held', tooLarge: false, warnings: [], adopted: true };
      return create(p, run, rootId, at);
    }
    if (known.content_hash === p.row.content_hash) {
      const live = deps.items.get(known.item_id);
      return { state: live !== undefined && live.trashedAt === null ? 'unchanged' : 'skipped', itemId: known.item_id, detail: live !== undefined && live.trashedAt === null ? null : 'item-in-trash', tooLarge: false, warnings: live !== undefined && live.trashedAt === null ? [] : ['item-in-trash'] };
    }
    return version(p, run, known.item_id);
  }

  async function run(runId: string, label: string, signal: AbortSignal | undefined): Promise<CommitLoopResult> {
    let current = getRun(db, runId);
    if (current === undefined || current.state !== 'committing') return 'stopped';
    const rootId = ensureRunCollection(current, label);
    let batchNo = 0;
    for (;;) {
      if (signal?.aborted === true) throw new Error('The commit was interrupted.');
      current = getRun(db, runId);
      if (current === undefined || current.state !== 'committing') return 'stopped';
      await deps.hooks?.beforeBatch?.(runId, batchNo);
      current = getRun(db, runId);
      if (current === undefined || current.state !== 'committing') return 'stopped';

      // The next batch: pending rows after the cursor, by count and by body bytes (always at least one).
      const candidates = db.prepare(`SELECT ${STAGED_COLUMNS} FROM import_staged_items WHERE run_id = ? AND ordinal > ? AND state = 'pending' ORDER BY ordinal LIMIT ?`).all(runId, current.commit_cursor, deps.batchMax) as unknown as StagedRow[];
      if (candidates.length === 0) return 'done';
      const rows: StagedRow[] = [];
      let bytes = 0;
      for (const candidate of candidates) {
        if (rows.length > 0 && bytes + candidate.body_bytes > deps.batchBytes) break;
        rows.push(candidate);
        bytes += candidate.body_bytes;
      }

      const plans: Plan[] = [];
      for (const row of rows) plans.push(await plan(row, current.source_kind));
      // The run may have been cancelled while the documents were built: re-read just before the (synchronous) write.
      const writing = getRun(db, runId);
      if (writing === undefined || writing.state !== 'committing') return 'stopped';

      const touched: string[] = [];
      commit(ctx, () => {
        const at = ctx.now();
        const totals = { created: 0, versioned: 0, unchanged: 0, skipped: 0, failed: 0, tooLarge: 0 };
        const warnings = new Map<string, { count: number; sourceIds: string[] }>();
        const warn = (code: string, sourceId: string): void => {
          const entry = warnings.get(code) ?? { count: 0, sourceIds: [] };
          entry.count += 1;
          if (entry.sourceIds.length < 5) entry.sourceIds.push(sourceId);
          warnings.set(code, entry);
        };
        for (const p of plans) {
          db.exec('SAVEPOINT import_item');
          let outcome: ItemOutcome;
          try {
            outcome = writeOne(p, writing, rootId, at);
            db.exec('RELEASE import_item');
          } catch {
            db.exec('ROLLBACK TO import_item');
            db.exec('RELEASE import_item');
            outcome = { state: 'failed', itemId: null, detail: 'item-failed', tooLarge: false, warnings: ['item-failed'] };
            const known = p.known;
            if (known !== undefined) touched.push(known.item_id);
          }
          if (outcome.itemId !== null) touched.push(outcome.itemId);
          if (outcome.state === 'created' || outcome.state === 'versioned' || outcome.adopted === true) {
            const stamp = iso(at);
            db.prepare(
              `INSERT INTO import_sources(source_kind, source_id, item_id, content_hash, run_id, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(source_kind, source_id) DO UPDATE SET item_id = excluded.item_id, content_hash = excluded.content_hash, run_id = excluded.run_id, updated_at = excluded.updated_at`,
            ).run(writing.source_kind, p.row.source_id, outcome.itemId, p.row.content_hash, runId, stamp, stamp);
          }
          db.prepare('UPDATE import_staged_items SET state = ?, item_id = ?, detail = ? WHERE run_id = ? AND ordinal = ?').run(outcome.state, outcome.itemId, outcome.detail, runId, p.row.ordinal);
          totals[outcome.state] += 1;
          if (outcome.tooLarge) totals.tooLarge += 1;
          for (const code of outcome.warnings) warn(code, p.row.source_id);
        }
        const merged = new Map<string, { count: number; sourceIds: string[] }>();
        for (const w of JSON.parse(writing.warnings_json) as Array<{ code: string; count: number; sourceIds: string[] }>) merged.set(w.code, { count: w.count, sourceIds: w.sourceIds });
        for (const [code, entry] of warnings) {
          const had = merged.get(code);
          merged.set(code, { count: (had?.count ?? 0) + entry.count, sourceIds: [...(had?.sourceIds ?? []), ...entry.sourceIds].slice(0, 5) });
        }
        const list = [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, 50).map(([code, v]) => ({ code, count: v.count, sourceIds: v.sourceIds }));
        db.prepare(
          `UPDATE import_runs SET commit_cursor = ?, created_items = created_items + ?, versioned_items = versioned_items + ?, unchanged_items = unchanged_items + ?, skipped_items = skipped_items + ?,
             failed_items = failed_items + ?, too_large_items = too_large_items + ?, warnings_json = ?, updated_at = ? WHERE id = ?`,
        ).run(plans[plans.length - 1]!.row.ordinal, totals.created, totals.versioned, totals.unchanged, totals.skipped, totals.failed, totals.tooLarge, JSON.stringify(list), iso(at), runId);
      });
      // Documents applied inside the transaction notify now that it has committed; a failed item's cached document is dropped so the next read comes from the database.
      docs.flushEvents();
      for (const id of new Set(touched)) docs.evict(id);
      batchNo += 1;
      await deps.hooks?.afterBatch?.(runId, batchNo);
    }
  }

  return { run };
}

function restoreAsBatched(live: Y.Doc, target: Y.Doc): { changed: boolean; updates: Uint8Array[] } {
  const planned = restoreAsBatchedForwardEdit(live, Y.encodeStateAsUpdate(target), RESTORE_TRANSACTION_BYTES, RESTORE_ORIGIN);
  return { changed: planned.changed, updates: planned.updates };
}
