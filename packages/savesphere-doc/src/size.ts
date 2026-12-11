import * as Y from 'yjs';
import * as buffer from 'lib0/buffer';
import { measureDocInk } from './ink.js';
import { measureRecognition } from './ink-recognition.js';

/**
 * Document ceilings (PD-161, measured at Milestone 861): a rich note's Yjs state may not exceed this many bytes, and a
 * single update (or bridge payload) may not exceed the update ceiling. Images and files are blobs, never inlined.
 */
export const DOC_STATE_CEILING_BYTES = 4 * 1024 * 1024;
export const DOC_UPDATE_CEILING_BYTES = 256 * 1024;

export interface DocSize {
  /** Bytes of `Y.encodeStateAsUpdate` (the full state a replica stores or the Hub sends). */
  stateBytes: number;
  /** Bytes after the update is re-encoded with the v2 encoder. */
  stateBytesV2: number;
  /** Encoded ink in the document (stroke data plus the per-stroke overhead of PD-219) across every `ink:<blockId>` map. It is already part of `stateBytes`: the state ceiling covers ink and text together. */
  inkBytes: number;
  inkStrokes: number;
  /** Handwriting-recognition records (`inktext:<blockId>` maps, Milestone 973) and the JSON size of their values. Also part of `stateBytes`. */
  recognitionRecords: number;
  recognitionBytes: number;
}

export function measureDoc(doc: Y.Doc): DocSize {
  const ink = measureDocInk(doc);
  const recognition = measureRecognition(doc);
  return {
    stateBytes: Y.encodeStateAsUpdate(doc).byteLength,
    stateBytesV2: Y.encodeStateAsUpdateV2(doc).byteLength,
    inkBytes: ink.bytes,
    inkStrokes: ink.strokes,
    recognitionRecords: recognition.records,
    recognitionBytes: recognition.bytes,
  };
}

export function updateBytes(update: Uint8Array): number {
  return update.byteLength;
}

export type CeilingVerdict = { ok: true } | { ok: false; reason: 'doc-too-large' | 'update-too-large'; bytes: number; limit: number };

export function checkStateCeiling(stateBytes: number, limit = DOC_STATE_CEILING_BYTES): CeilingVerdict {
  return stateBytes <= limit ? { ok: true } : { ok: false, reason: 'doc-too-large', bytes: stateBytes, limit };
}

export function checkUpdateCeiling(update: Uint8Array, limit = DOC_UPDATE_CEILING_BYTES): CeilingVerdict {
  return update.byteLength <= limit ? { ok: true } : { ok: false, reason: 'update-too-large', bytes: update.byteLength, limit };
}

/** Run an edit and return every update it emitted (one per transaction), in order. */
export function captureUpdates(doc: Y.Doc, edit: () => void): Uint8Array[] {
  const updates: Uint8Array[] = [];
  const listener = (update: Uint8Array): void => {
    updates.push(update);
  };
  doc.on('update', listener);
  try {
    edit();
  } finally {
    doc.off('update', listener);
  }
  return updates;
}

/** Bridge encoding for updates (the Android WebView message bridge and JSON payloads carry base64). */
export function updateToBase64(update: Uint8Array): string {
  return buffer.toBase64(update);
}

export function updateFromBase64(text: string): Uint8Array {
  return buffer.fromBase64(text);
}
