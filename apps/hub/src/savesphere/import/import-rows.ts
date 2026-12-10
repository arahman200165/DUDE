import type { Db } from '@dude-devtools/sqlite-store';
import type { SaveSphereImportRun, SaveSphereImportRunFailure, SaveSphereImportRunState, SaveSphereImportWarning } from '@dude-devtools/contracts/hub';

/** The rows of the import framework tables (migration 0024) and the wire shape of a run. */
export interface RunRow {
  id: string;
  source_kind: string;
  state: SaveSphereImportRunState;
  file_name: string | null;
  archive_sha256: string | null;
  archive_size: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  collection_id: string | null;
  report_item_id: string | null;
  staged_items: number;
  staged_attachments: number;
  staged_bytes: number;
  commit_cursor: number;
  created_items: number;
  versioned_items: number;
  unchanged_items: number;
  skipped_items: number;
  failed_items: number;
  too_large_items: number;
  warnings_json: string;
  report_json: string | null;
  preview_digest: string | null;
  error: string | null;
}

export interface StagedRow {
  ordinal: number;
  source_id: string;
  item_type: 'note' | 'bookmark' | 'file';
  title: string;
  body_format: 'markdown' | 'plain' | null;
  body_text: string | null;
  body_bytes: number;
  url: string | null;
  tags_json: string;
  collection_path_json: string;
  source_meta_json: string | null;
  attachments_json: string;
  content_hash: string;
}

export const RUN_COLUMNS = 'id, source_kind, state, file_name, archive_sha256, archive_size, created_at, updated_at, finished_at, collection_id, report_item_id, staged_items, staged_attachments, staged_bytes, commit_cursor, created_items, versioned_items, unchanged_items, skipped_items, failed_items, too_large_items, warnings_json, report_json, preview_digest, error';
export const STAGED_COLUMNS = 'ordinal, source_id, item_type, title, body_format, body_text, body_bytes, url, tags_json, collection_path_json, source_meta_json, attachments_json, content_hash';

export const FINAL_STATES: ReadonlySet<SaveSphereImportRunState> = new Set(['committed', 'cancelled', 'failed']);

export const getRun = (db: Db, id: string): RunRow | undefined => db.prepare(`SELECT ${RUN_COLUMNS} FROM import_runs WHERE id = ?`).get(id) as RunRow | undefined;

export function warningsOf(row: Pick<RunRow, 'warnings_json'>): SaveSphereImportWarning[] {
  try {
    const parsed: unknown = JSON.parse(row.warnings_json);
    return Array.isArray(parsed) ? (parsed as SaveSphereImportWarning[]) : [];
  } catch {
    return [];
  }
}

export function toRunView(row: RunRow): SaveSphereImportRun {
  const done = row.created_items + row.versioned_items + row.unchanged_items + row.skipped_items + row.failed_items;
  return {
    id: row.id, sourceKind: row.source_kind, state: row.state, fileName: row.file_name, archiveBytes: Number(row.archive_size), archiveSha256: row.archive_sha256,
    createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at,
    staged: { items: row.staged_items, attachments: row.staged_attachments, bytes: Number(row.staged_bytes) },
    commit: { done, created: row.created_items, versioned: row.versioned_items, unchanged: row.unchanged_items, skipped: row.skipped_items, failed: row.failed_items, tooLarge: row.too_large_items },
    warnings: warningsOf(row), collectionId: row.collection_id, reportItemId: row.report_item_id, error: row.error as SaveSphereImportRunFailure | null,
  };
}
