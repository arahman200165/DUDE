/**
 * Document kinds and `doc_id` (32-SS4, Milestone 967, PD-218). A Yjs document used to be keyed by its item (one body per item); it now has its own identity, a `doc_id`, and a closed
 * `kind`:
 *
 * - `note-body`: the rich-text body of a `note` or `bookmark` item (the only kind before 32-SS4). Its `doc_id` is derived from the item, so no client ever rewrites an ID.
 * - `canvas`: the element map of a `canvas` item (Track D). One per item.
 * - `pdf-annotations`: the annotation layer of one PDF attachment, for the exact bytes it was made on (PD-226): one per (item, attachment, source SHA-256).
 *
 * Every derivation below is deterministic and pure, so the Hub, the desktop replica and the Android replica compute the same ID offline. The Hub's migration 0026 derives the `note-body`
 * ID of an existing row in SQL (`'note-body:' || item_id`); `noteBodyDocId` is the one TypeScript statement of the same rule and the migration spec pins them together.
 */
export const DOC_KINDS = ['note-body', 'canvas', 'pdf-annotations'] as const;
export type DocKind = (typeof DOC_KINDS)[number];

/** The longest `doc_id`: the `pdf-annotations` form is 16 + 64 (attachment id) + 1 + 64 (SHA-256) = 145 characters. */
export const DOC_ID_MAX_LENGTH = 160;

const DOC_ID_RE = /^((note-body|canvas):[A-Za-z0-9_-]{1,64}|pdf-annotations:[A-Za-z0-9_-]{1,64}:[0-9a-f]{64})$/;

export function isDocKind(value: unknown): value is DocKind {
  return typeof value === 'string' && (DOC_KINDS as readonly string[]).includes(value);
}

/** The `doc_id` of an item's note body (PD-218): `note-body:<itemId>`. */
export function noteBodyDocId(itemId: string): string {
  return `note-body:${itemId}`;
}

/** The `doc_id` of a canvas item's document: `canvas:<itemId>`. */
export function canvasDocId(itemId: string): string {
  return `canvas:${itemId}`;
}

/** The `doc_id` of the annotation layer of one PDF attachment, for the exact bytes `sourceSha256` names: `pdf-annotations:<attachmentId>:<sha256>`. */
export function pdfAnnotationsDocId(attachmentId: string, sourceSha256: string): string {
  return `pdf-annotations:${attachmentId}:${sourceSha256}`;
}

/** The kind a well-formed `doc_id` names, or null when it is not one (the shape is checked, not the existence of the item). */
export function docKindOfId(docId: string): DocKind | null {
  if (docId.length > DOC_ID_MAX_LENGTH || !DOC_ID_RE.test(docId)) return null;
  return docId.slice(0, docId.indexOf(':')) as DocKind;
}

export function isDocId(value: unknown): value is string {
  return typeof value === 'string' && docKindOfId(value) !== null;
}
