import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v27 (32-SS4, Milestone 967, PD-218, PD-226, PD-229, PD-230): the PDF annotation-layer map and the recognition state. Timestamps are ISO-8601 UTC TEXT. Never edit once shipped.
 *
 * `pdf_annotation_layers` (PD-218, PD-226): maps (`item_id`, `attachment_id`, `source_sha256`) to the `doc_id` of the `pdf-annotations` document that holds the layer. The layer follows the exact
 * bytes: a different PDF (a different SHA-256) is a different layer, so replacing an attachment never moves annotations onto content they were not made on. `doc_id` is
 * `pdf-annotations:<attachmentId>:<sha256>` (`pdfAnnotationsDocId` in `@dude-devtools/savesphere`), the primary key, so registering a layer is idempotent. It has no foreign key to `doc_state`:
 * the map is written first and the document is created lazily on first use (`doc_state` for a `pdf-annotations` row always has a layer, which the doc store checks). The rows cascade from the item and from
 * the attachment, and the delete trigger removes the layer's document with it, so no annotation document outlives the layer that names it. The PDF blob is never touched by any of this.
 *
 * `recognition_pages` (PD-229, PD-230): the per-page result of an OCR or ink recognition run, beside the `derived_artifacts` row (`artifact_id`) that carries the processor, version, parameter hash, source
 * SHA-256 and time and whose output blob holds the text. `page` is 1-based for a PDF page and 0 for a single image. `state` is `recognized`, `low-confidence` (below the owner's threshold, flagged in the item
 * view), `empty` (the engine found nothing: "awaiting text recognition" keeps a reason), `failed` or `skipped` (over a limit, or the item is excluded); `reason` is one closed code, never a message. `engine` and
 * `engine_version` name what read the page (PD-229 keeps the engine honest: Tesseract, the Windows ink recognizer, a later cloud adapter), `confidence` is 0 to 1 when the engine reports one, and
 * `reduced_resolution` marks a page rendered under the 300 DPI cap. A successful recognition removes the item's `awaiting-text-recognition` marker artifact in the service, not here. Rows cascade from the artifact and the item.
 *
 * `recognition_item_flags` (PD-229, the cloud slot built empty): one row per item the owner has marked "never send to cloud". The flag is stored now so a later adapter cannot forget it; the vault is
 * always excluded in code, not by a row.
 *
 * `recognition_backfill` (PD-230): the cursor of a named, throttled, resumable backfill (`ocr-backfill`): the state, the last item examined, counts, and the start and end. It is a job cursor, so it is scrubbed
 * from a backup copy like the `jobs` queue (a restored Hub starts the walk again; the walk skips what already has a result).
 */
export const saveSphereMigration0027: Migration = {
  version: 27,
  name: 'annotation-layers-recognition',
  minReaderVersion: 27,
  sql: `
CREATE TABLE pdf_annotation_layers (
  doc_id TEXT PRIMARY KEY CHECK (length(doc_id) BETWEEN 1 AND 160 AND doc_id LIKE 'pdf-annotations:%'),
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  source_sha256 TEXT NOT NULL CHECK (length(source_sha256) = 64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX idx_pdf_annotation_layers_identity ON pdf_annotation_layers(item_id, attachment_id, source_sha256);
CREATE INDEX idx_pdf_annotation_layers_attachment ON pdf_annotation_layers(attachment_id);
CREATE TRIGGER pdf_annotation_layers_ad AFTER DELETE ON pdf_annotation_layers BEGIN
  DELETE FROM doc_state WHERE doc_id = old.doc_id;
END;
CREATE TABLE recognition_pages (
  artifact_id TEXT NOT NULL REFERENCES derived_artifacts(id) ON DELETE CASCADE,
  page INTEGER NOT NULL CHECK (page >= 0),
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('recognized', 'low-confidence', 'empty', 'failed', 'skipped')),
  engine TEXT NOT NULL CHECK (length(engine) BETWEEN 1 AND 64),
  engine_version TEXT NOT NULL DEFAULT '' CHECK (length(engine_version) <= 32),
  confidence REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  reduced_resolution INTEGER NOT NULL DEFAULT 0 CHECK (reduced_resolution IN (0, 1)),
  reason TEXT CHECK (reason IS NULL OR length(reason) <= 64),
  recognized_at TEXT NOT NULL,
  PRIMARY KEY (artifact_id, page)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_recognition_pages_item ON recognition_pages(item_id, state);
CREATE TABLE recognition_item_flags (
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  never_cloud INTEGER NOT NULL DEFAULT 0 CHECK (never_cloud IN (0, 1)),
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE recognition_backfill (
  name TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 32),
  state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle', 'running', 'done', 'failed')),
  cursor_item_id TEXT CHECK (cursor_item_id IS NULL OR length(cursor_item_id) <= 64),
  scanned INTEGER NOT NULL DEFAULT 0 CHECK (scanned >= 0),
  queued INTEGER NOT NULL DEFAULT 0 CHECK (queued >= 0),
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL
) STRICT;
`,
};
