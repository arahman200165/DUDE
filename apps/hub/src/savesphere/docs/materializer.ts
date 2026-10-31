import { createHash } from 'node:crypto';
import * as Y from 'yjs';
import { transaction } from '@dude/sqlite-store';
import type { Db } from '@dude/sqlite-store';
import { extractFromDoc } from '@dude/savesphere-doc';
import type { Extracted, WikilinkRef } from '@dude/savesphere-doc';

/**
 * Document materializer (32-SS2, Milestone 866, PD-158): turns a note's Yjs state into the rows the rest of SaveSphere reads, the passages in
 * `doc_blocks` (searched by Milestone 869) and the item's derived links (backlinks), and tells the change feed that the document moved.
 *
 * Trust rule (PD-158, "derived data computed by the writer"): a writer MAY ship its own passages and links with an update (a replica or the
 * editor host has them for free), and the routes of Milestone 867 may accept that field, but the Hub never stores it. The Hub recomputes both
 * from its own merged state with `extractFromDoc` and trusts only that result: a buggy or hostile writer can neither plant a passage the
 * document does not contain nor a link the document does not make, and two writers that merge into the same state always yield the same rows.
 *
 * Materialization is idempotent and is debounced per item: a burst of updates schedules one pass (`quietMs` after the last, at most
 * `maxWaitMs` after the first). `doc_state.materialized_seq` records the update a pass reflected, so `catchUp` finishes whatever a crash left
 * behind. Each pass is one transaction: rows, links and feed entry commit together or not at all.
 */
export interface DerivedLinkInput {
  blockId: string;
  targetItemId: string;
  targetBlockId?: string;
  label?: string;
}

/** What the materializer needs from the notes-core services; narrow so the doc store never imports them (wired in `wire.ts`). */
export interface DocHost {
  /** Replaces the item's derived (`wikilink`) links with exactly this list; manual links are untouched. */
  replaceDerivedLinks(itemId: string, links: readonly DerivedLinkInput[], at: number): void;
  /** Appends the `doc` entry to the SaveSphere change feed, in the caller's transaction (a replica learns the item has newer updates). */
  appendDocFeed(entry: { itemId: string; seq: number; at: number; deviceId: string | null }): void;
}

export interface Scheduler {
  /** Runs `fn` after `ms`; returns the cancel function. */
  after(ms: number, fn: () => void): () => void;
}

export const realScheduler: Scheduler = {
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export const MATERIALIZE_QUIET_MS = 750;
export const MATERIALIZE_MAX_WAIT_MS = 5000;
export const MATERIALIZE_RETRY_MS = 5000;

export interface MaterializerOptions {
  db: Db;
  host: DocHost;
  now: () => number;
  /** The current merged document and its sequence number (the store's cache); throws when the item has no document. */
  load(itemId: string): { doc: Y.Doc; seq: number };
  scheduler?: Scheduler;
  quietMs?: number;
  maxWaitMs?: number;
  retryMs?: number;
  /** Called with the item id when a pass failed (it is retried); never with content. */
  onError?: (itemId: string, error: unknown) => void;
  /** Called after every pass's transaction ended, committed (`ok`) or rolled back, so the store can release or discard what the pass queued. */
  settle?: (itemId: string, ok: boolean) => void;
}

export interface Materializer {
  /** Debounced: (re)starts the quiet window of the item. */
  schedule(itemId: string): void;
  /** Runs a pass now (cancelling a pending one) and returns the sequence number it reflected, or null when the item has no document. */
  run(itemId: string, deviceId?: string | null): number | null;
  /** Runs every pending pass now (shutdown, specs). */
  flush(): void;
  /** Materializes every document whose passages are behind its updates (start-up, and a periodic sweep). Returns how many ran. */
  catchUp(limit?: number): number;
  pending(): number;
  /** Cancels timers; does not flush. */
  dispose(): void;
}

interface Pending {
  cancel: () => void;
  firstAt: number;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export function createMaterializer(options: MaterializerOptions): Materializer {
  const { db, host, now } = options;
  const scheduler = options.scheduler ?? realScheduler;
  const quietMs = options.quietMs ?? MATERIALIZE_QUIET_MS;
  const maxWaitMs = options.maxWaitMs ?? MATERIALIZE_MAX_WAIT_MS;
  const retryMs = options.retryMs ?? MATERIALIZE_RETRY_MS;
  const pending = new Map<string, Pending>();

  const existing = (itemId: string): string[] =>
    (db.prepare('SELECT block_id, kind, hash FROM doc_blocks WHERE item_id = ? ORDER BY ordinal').all(itemId) as Array<{ block_id: string; kind: string; hash: string }>)
      .map((row) => `${row.block_id}\u0000${row.kind}\u0000${row.hash}`);

  function writePassages(itemId: string, extracted: Extracted): void {
    const rows = extracted.passages.map((p) => ({ blockId: p.blockId, kind: p.fieldKind, text: p.text, hash: sha256(p.text) }));
    const next = rows.map((r) => `${r.blockId}\u0000${r.kind}\u0000${r.hash}`);
    const before = existing(itemId);
    if (before.length === next.length && before.every((value, i) => value === next[i])) return;
    db.prepare('DELETE FROM doc_blocks WHERE item_id = ?').run(itemId);
    const insert = db.prepare('INSERT INTO doc_blocks(item_id, ordinal, block_id, kind, text, hash) VALUES(?, ?, ?, ?, ?, ?)');
    rows.forEach((r, ordinal) => insert.run(itemId, ordinal, r.blockId, r.kind, r.text, r.hash));
  }

  function run(itemId: string, deviceId: string | null = null): number | null {
    pending.get(itemId)?.cancel();
    pending.delete(itemId);
    let reflected: number | null;
    try {
      reflected = transaction(db, () => {
        const row = db.prepare('SELECT last_seq, materialized_seq FROM doc_state WHERE item_id = ?').get(itemId) as { last_seq: number; materialized_seq: number } | undefined;
        if (row === undefined) return null;
        const { doc, seq } = options.load(itemId);
        const extracted = extractFromDoc(doc);
        const at = now();
        writePassages(itemId, extracted);
        host.replaceDerivedLinks(itemId, extracted.links.map((l: WikilinkRef) => ({
          blockId: l.blockId, targetItemId: l.targetItemId, ...(l.targetBlockId ? { targetBlockId: l.targetBlockId } : {}), ...(l.label ? { label: l.label } : {}),
        })), at);
        if (seq > row.materialized_seq) host.appendDocFeed({ itemId, seq, at, deviceId });
        db.prepare('UPDATE doc_state SET materialized_seq = ? WHERE item_id = ?').run(seq, itemId);
        return seq;
      });
    } catch (error) {
      options.settle?.(itemId, false);
      throw error;
    }
    options.settle?.(itemId, true);
    return reflected;
  }

  function arm(itemId: string, delay: number, firstAt: number): void {
    const cancel = scheduler.after(delay, () => {
      pending.delete(itemId);
      try {
        run(itemId);
      } catch (error) {
        options.onError?.(itemId, error);
        arm(itemId, retryMs, now());
      }
    });
    pending.set(itemId, { cancel, firstAt });
  }

  return {
    schedule(itemId) {
      const current = pending.get(itemId);
      const at = now();
      const firstAt = current?.firstAt ?? at;
      current?.cancel();
      arm(itemId, Math.max(0, Math.min(quietMs, maxWaitMs - (at - firstAt))), firstAt);
    },
    run,
    flush() {
      for (const itemId of [...pending.keys()]) run(itemId);
    },
    catchUp(limit = 50) {
      const rows = db.prepare('SELECT item_id FROM doc_state WHERE materialized_seq < last_seq ORDER BY item_id LIMIT ?').all(limit) as Array<{ item_id: string }>;
      let ran = 0;
      for (const row of rows) {
        try {
          if (run(row.item_id) !== null) ran += 1;
        } catch (error) {
          options.onError?.(row.item_id, error);
        }
      }
      return ran;
    },
    pending: () => pending.size,
    dispose() {
      for (const entry of pending.values()) entry.cancel();
      pending.clear();
    },
  };
}
