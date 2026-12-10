import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Db } from '@dude-devtools/sqlite-store';
import { transaction } from '@dude-devtools/sqlite-store';
import type { SaveSphereImportWarning } from '@dude-devtools/contracts/hub';
import { addBlobRef, recordBlob } from '../../blobs/registry.js';
import type { BlobStore } from '../../blobs/blob-store.js';
import { IMPORT_ITEMS_FILE, IMPORT_WARNINGS_FILE } from './import-parse-worker.js';
import type { StagedRecord, WarningSummary } from './import-parse-worker.js';

/**
 * Hub side of the staging step of an import run (32-SS3, Milestone 912, PD-197): reads what the parse worker wrote (`items.jsonl`, one byte file per attachment, `warnings.json`) and writes the run's
 * staging rows. Staged attachment bytes go into the blob store at once and are held by an `import-staged` reference of the run (released when the run ends), so a commit never needs the work directory
 * and a restored Hub that lost the work directory still commits. Nothing here reads the library: staging is invisible to search, the change feed, export and sync (the tables are in none of them).
 *
 * `content_hash` is the idempotency hash: the title, body, address, tags and attachment contents of the item, in a fixed order, so the same source item exports to the same hash.
 */
export const IMPORT_STAGED_BLOB_OWNER = 'import-staged';
export const IMPORT_ARCHIVE_BLOB_OWNER = 'import-archive';
export const STAGING_BATCH = 200;

export interface StagedAttachment {
  name: string;
  mediaType: string;
  role: 'attachment' | 'original';
  size: number;
  sha256: string;
}

export interface StagingResult {
  items: number;
  attachments: number;
  bytes: number;
  /** Binds a commit to the staged content: SHA-256 over the run id and every item's ordinal, source id and content hash. */
  digest: string;
  warnings: SaveSphereImportWarning[];
}

export function contentHashOf(record: Pick<StagedRecord, 'type' | 'title' | 'body' | 'url' | 'tags'>, attachments: ReadonlyArray<Pick<StagedAttachment, 'name' | 'mediaType' | 'sha256'>>): string {
  const canonical = JSON.stringify([
    record.type, record.title, record.body?.format ?? null, record.body?.text ?? null, record.url, [...record.tags].sort(),
    attachments.map((a) => [a.name, a.mediaType, a.sha256]),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((x) => typeof x === 'string');

function isStagedRecord(value: unknown): value is StagedRecord {
  if (!isRecord(value)) return false;
  const body = value['body'];
  return typeof value['sourceId'] === 'string' && (value['type'] === 'note' || value['type'] === 'bookmark' || value['type'] === 'file') && typeof value['title'] === 'string'
    && (body === null || (isRecord(body) && typeof body['text'] === 'string' && (body['format'] === 'markdown' || body['format'] === 'plain')))
    && (value['url'] === null || typeof value['url'] === 'string') && isStrings(value['tags']) && isStrings(value['collectionPath'])
    && (value['sourceMeta'] === null || isRecord(value['sourceMeta']))
    && Array.isArray(value['attachments']) && value['attachments'].every((a) => isRecord(a) && typeof a['file'] === 'string' && typeof a['sha256'] === 'string' && typeof a['size'] === 'number' && typeof a['name'] === 'string' && typeof a['mediaType'] === 'string' && (a['role'] === 'attachment' || a['role'] === 'original'));
}

export interface IngestOptions {
  db: Db;
  blobs: Pick<BlobStore, 'put'>;
  runId: string;
  outputDir: string;
  now: () => number;
  /** Called between batches; throw to stop (a cancelled run). */
  checkpoint?: () => void;
}

/** Reads the worker's output into `import_staged_items` (and the staged blob references). Throws on an unreadable output; a duplicate source id inside the archive is a warning, the first one wins. */
export async function ingestParseOutput(options: IngestOptions): Promise<StagingResult> {
  const { db, blobs, runId, outputDir } = options;
  const digest = createHash('sha256').update(`savesphere.import-run/v1|${runId}|`);
  const seen = new Set<string>();
  const duplicates: string[] = [];
  let ordinal = 0;
  let attachments = 0;
  let bytes = 0;

  const lines = createInterface({ input: createReadStream(path.join(outputDir, IMPORT_ITEMS_FILE), { encoding: 'utf8' }), crlfDelay: Infinity });
  let batch: Array<{ record: StagedRecord; stored: StagedAttachment[]; hash: string; ordinal: number }> = [];

  const flush = (): void => {
    if (batch.length === 0) return;
    const rows = batch;
    batch = [];
    const at = options.now();
    transaction(db, () => {
      const insert = db.prepare(
        `INSERT INTO import_staged_items(run_id, ordinal, source_id, item_type, title, body_format, body_text, body_bytes, url, tags_json, collection_path_json, source_meta_json, attachments_json, content_hash)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const { record, stored, hash, ordinal: at0 } of rows) {
        insert.run(
          runId, at0, record.sourceId, record.type, record.title, record.body?.format ?? null, record.body?.text ?? null, record.body === null ? 0 : Buffer.byteLength(record.body.text, 'utf8'),
          record.url, JSON.stringify(record.tags), JSON.stringify(record.collectionPath), record.sourceMeta === null ? null : JSON.stringify(record.sourceMeta), JSON.stringify(stored), hash,
        );
        for (const attachment of stored) {
          recordBlob(db, { sha256: attachment.sha256, size: attachment.size, now: at });
          addBlobRef(db, { sha256: attachment.sha256, ownerKind: IMPORT_STAGED_BLOB_OWNER, ownerId: runId, now: at });
        }
      }
    });
    options.checkpoint?.();
  };

  try {
    for await (const line of lines) {
      if (line.length === 0) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { throw new Error('staging-unreadable'); }
      if (!isStagedRecord(parsed)) throw new Error('staging-unreadable');
      const record = parsed;
      if (seen.has(record.sourceId)) { duplicates.push(record.sourceId); continue; }
      seen.add(record.sourceId);
      const stored: StagedAttachment[] = [];
      for (const attachment of record.attachments) {
        const file = path.join(outputDir, path.basename(attachment.file));
        const put = await blobs.put(createReadStream(file), { expectedSha256: attachment.sha256 });
        stored.push({ name: attachment.name, mediaType: attachment.mediaType, role: attachment.role, size: put.size, sha256: put.sha256 });
        attachments += 1;
        bytes += put.size;
      }
      if (record.body !== null) bytes += Buffer.byteLength(record.body.text, 'utf8');
      const hash = contentHashOf(record, stored);
      digest.update(`${ordinal}:${record.sourceId}:${hash}|`);
      batch.push({ record, stored, hash, ordinal });
      ordinal += 1;
      if (batch.length >= STAGING_BATCH) flush();
    }
    flush();
  } finally {
    lines.close();
  }

  const warnings = new Map<string, WarningSummary>();
  try {
    const raw: unknown = JSON.parse(await readFile(path.join(outputDir, IMPORT_WARNINGS_FILE), 'utf8'));
    if (isRecord(raw)) {
      for (const [code, value] of Object.entries(raw)) {
        if (isRecord(value) && typeof value['count'] === 'number' && isStrings(value['sourceIds'])) warnings.set(code, { count: value['count'], sourceIds: value['sourceIds'].slice(0, 5) });
      }
    }
  } catch { /* no warnings file: none */ }
  if (duplicates.length > 0) warnings.set('duplicate-source-id', { count: duplicates.length, sourceIds: duplicates.slice(0, 5) });

  return { items: ordinal, attachments, bytes, digest: digest.digest('hex'), warnings: warningList(warnings) };
}

/** The closed list shape of the run's warnings (sorted by code, at most 50). */
export function warningList(map: ReadonlyMap<string, WarningSummary>): SaveSphereImportWarning[] {
  return [...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, 50).map(([code, value]) => ({ code, count: Math.max(0, Math.trunc(value.count)), sourceIds: value.sourceIds.slice(0, 5) }));
}
