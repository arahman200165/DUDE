import type * as Y from 'yjs';
import { EDITOR_SCHEMA_VERSION, META_FIELD, SCHEMA_VERSION_META_KEY } from '@dude-devtools/savesphere-doc';

/**
 * Whether this editor build may write to a document (PD-223). A document records the highest editor schema version that wrote to it in its `meta` map, and only
 * when it first gained a node a version-1 editor cannot draw (`inkBlock`, `image`), so a note that never had one stays byte-stable. A reader whose supported
 * version is lower must not edit: it would drop nodes it does not know. It reports `update-required` and the host shows the note read-only.
 */
export interface EditorCompatibility {
  readonly writable: boolean;
  readonly reason: 'update-required' | null;
  /** The version recorded in the document, or null when it never recorded one (a version-1 document). */
  readonly documentVersion: number | null;
  readonly supportedVersion: number;
}

/** The version a document records, or null when absent or not a plain non-negative integer (a malformed value never locks a note). */
export function documentSchemaVersion(doc: Y.Doc): number | null {
  const value: unknown = doc.getMap(META_FIELD).get(SCHEMA_VERSION_META_KEY);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function editorCompatibility(doc: Y.Doc, supportedVersion: number = EDITOR_SCHEMA_VERSION): EditorCompatibility {
  const documentVersion = documentSchemaVersion(doc);
  if (documentVersion !== null && documentVersion > supportedVersion) return { writable: false, reason: 'update-required', documentVersion, supportedVersion };
  return { writable: true, reason: null, documentVersion, supportedVersion };
}

/**
 * Record the schema version in the document when it has none, or a lower one (called when an `inkBlock` or an `image` is first inserted; never on open). Returns whether
 * it wrote. A document of a newer schema is left alone.
 */
export function recordSchemaVersion(doc: Y.Doc, version: number = EDITOR_SCHEMA_VERSION): boolean {
  const current = documentSchemaVersion(doc);
  if (current !== null && current >= version) return false;
  doc.transact(() => doc.getMap(META_FIELD).set(SCHEMA_VERSION_META_KEY, version));
  return true;
}
