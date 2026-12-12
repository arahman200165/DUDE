import { describe, expect, it } from 'vitest';
import { LAYER_MISMATCH_NOTICE, decideLayerBinding, sha256Hex } from './layer-binding.js';
import { annotationLayerDocId } from '../../identity.js';

const ATTACHMENT = 'att_1';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

describe('sha256Hex', () => {
  it('is the lower-case hex of the digest of exactly these bytes (WebCrypto)', async () => {
    const digest = (algorithm: 'SHA-256', data: Uint8Array): Promise<ArrayBuffer> => crypto.subtle.digest(algorithm, data as BufferSource);
    expect(await sha256Hex(new TextEncoder().encode('abc'), digest)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256Hex(new Uint8Array(0), digest)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('layer by SHA (PD-218, PD-226)', () => {
  const layerFor = (sha: string) => ({ docId: annotationLayerDocId(ATTACHMENT, sha), sourceSha256: sha });

  it('binds when the Hub layer is the layer of the bytes on screen', () => {
    expect(decideLayerBinding({ attachmentId: ATTACHMENT, bytesSha256: SHA_A, layer: layerFor(SHA_A) })).toEqual({ kind: 'bind', docId: `pdf-annotations:${ATTACHMENT}:${SHA_A}` });
  });

  it('a changed file is a different layer: it never binds to the old one', () => {
    const result = decideLayerBinding({ attachmentId: ATTACHMENT, bytesSha256: SHA_B, layer: layerFor(SHA_A) });
    expect(result).toEqual({ kind: 'mismatch', message: LAYER_MISMATCH_NOTICE });
    expect(annotationLayerDocId(ATTACHMENT, SHA_A)).not.toBe(annotationLayerDocId(ATTACHMENT, SHA_B));
  });

  it('refuses a layer whose doc id does not name these bytes, or a hash that cannot form one', () => {
    expect(decideLayerBinding({ attachmentId: ATTACHMENT, bytesSha256: SHA_A, layer: { docId: annotationLayerDocId(ATTACHMENT, SHA_B), sourceSha256: SHA_A } }).kind).toBe('mismatch');
    expect(decideLayerBinding({ attachmentId: ATTACHMENT, bytesSha256: 'not-a-hash', layer: { docId: 'x', sourceSha256: 'not-a-hash' } }).kind).toBe('mismatch');
  });
});
