import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES, createNoteDoc, extractFromDoc, updateFromBase64, updateToBase64 } from '@dude-devtools/savesphere-doc';
import * as portable from '@dude-devtools/savesphere/bridge/index';
import {
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_STATE_CEILING_BYTES,
  BRIDGE_UPDATE_CEILING_BYTES,
  base64ToBytes,
  bytesOf,
  bytesToBase64,
  encodeToNative,
  parseToNative,
  updateMessage,
} from './bridge.js';

// The protocol itself (frames, validators, limits, ceilings round trips) is specified in `packages/savesphere/src/bridge/bridge.spec.ts`. This spec pins what only
// the Yjs side can: that the dependency-free copies agree with the document package and that a real update survives the bridge.
describe('bridge protocol (re-exported from @dude-devtools/savesphere)', () => {
  it('is the portable module itself, so the editor and Android host cannot diverge', () => {
    expect(BRIDGE_PROTOCOL_VERSION).toBe(portable.BRIDGE_PROTOCOL_VERSION);
    expect(encodeToNative).toBe(portable.encodeToNative);
    expect(parseToNative).toBe(portable.parseToNative);
  });

  it('keeps the dependency-free ceilings equal to the document package', () => {
    expect(BRIDGE_STATE_CEILING_BYTES).toBe(DOC_STATE_CEILING_BYTES);
    expect(BRIDGE_UPDATE_CEILING_BYTES).toBe(DOC_UPDATE_CEILING_BYTES);
  });

  it('writes the same base64 text as lib0, in both directions', () => {
    for (const length of [0, 1, 2, 3, 100, 4097]) {
      const data = new Uint8Array(length).map((_, i) => (i * 37 + 11) & 255);
      expect(bytesToBase64(data)).toBe(updateToBase64(data));
      expect(base64ToBytes(updateToBase64(data))).toEqual(data);
      expect(updateFromBase64(bytesToBase64(data))).toEqual(data);
    }
  });

  it('carries a real Yjs update through base64 and applies it', () => {
    const a = createNoteDoc();
    const b = createNoteDoc();
    let seen: Uint8Array | null = null;
    a.on('update', (update: Uint8Array) => {
      seen = update;
    });
    a.getMap('meta').set('title', 'x');
    const encoded = encodeToNative(updateMessage(1, seen!, extractFromDoc(a)));
    const parsed = encoded.ok ? parseToNative(encoded.frame) : null;
    if (!parsed?.ok || parsed.message.type !== 'update') throw new Error('expected an update frame');
    Y.applyUpdate(b, bytesOf(parsed.message.updateBase64));
    expect(b.getMap('meta').get('title')).toBe('x');
  });
});
