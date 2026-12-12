/**
 * Which layer belongs to which bytes (32-SS4, Milestone 978, PD-218, PD-226). A layer is keyed by (item, attachment, source SHA-256): the viewer hashes the bytes it was given, and the layer it
 * opens must be the one the Hub registered for exactly that hash. A changed file is a different `doc_id` and so a new, empty layer; nothing carries over. Pure, with the digest function injected.
 */
import { annotationLayerDocId } from '../../identity.js';

export const LAYER_NOTICE = 'Annotations belong to this exact file.';
export const LAYER_MISMATCH_NOTICE = 'This copy of the file differs from the one the Hub annotates, so its annotations are not shown. Open the item again.';

/** The SHA-256 of the bytes as lower-case hex. `digest` is `crypto.subtle.digest.bind(crypto.subtle)` in a browser. */
export async function sha256Hex(bytes: Uint8Array, digest: (algorithm: 'SHA-256', data: Uint8Array) => Promise<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await digest('SHA-256', bytes));
  let hex = '';
  for (const byte of hash) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export type LayerBinding =
  | { readonly kind: 'bind'; readonly docId: string }
  | { readonly kind: 'mismatch'; readonly message: string };

/**
 * Decides whether the layer the Hub answered for an attachment is the layer of the bytes on screen. `bind` only when the Hub's recorded hash, its `doc_id` and the hash of the bytes the viewer
 * holds all agree; otherwise the page stays view-only with a sentence.
 */
export function decideLayerBinding(input: { attachmentId: string; bytesSha256: string; layer: { docId: string; sourceSha256: string } }): LayerBinding {
  let expected: string;
  try {
    expected = annotationLayerDocId(input.attachmentId, input.bytesSha256);
  } catch {
    return { kind: 'mismatch', message: LAYER_MISMATCH_NOTICE };
  }
  if (input.layer.sourceSha256 !== input.bytesSha256 || input.layer.docId !== expected) return { kind: 'mismatch', message: LAYER_MISMATCH_NOTICE };
  return { kind: 'bind', docId: expected };
}
