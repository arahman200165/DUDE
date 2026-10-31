import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES, createNoteDoc, extractFromDoc, updateFromBase64, updateToBase64 } from '@dude/savesphere-doc';
import {
  BRIDGE_PROTOCOL_VERSION,
  MAX_CONTROL_FRAME_CHARS,
  MAX_STATE_FRAME_CHARS,
  MAX_UPDATE_FRAME_CHARS,
  base64Length,
  bytesOf,
  encodeToEditor,
  encodeToNative,
  parseToEditor,
  parseToNative,
  snapshotMessage,
  updateMessage,
  type ToEditorMessage,
  type ToNativeMessage,
} from './bridge.js';

/** Incompressible bytes of an exact length: a Yjs update is opaque to the bridge, only its size matters. */
function bytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = 0x9e3779b9;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

const frame = (message: object, version: unknown = BRIDGE_PROTOCOL_VERSION): string => JSON.stringify({ v: version, ...message });
const none = { passages: [], links: [] };

describe('bridge protocol (spike 862)', () => {
  it('round-trips an update at the update ceiling through the native direction', () => {
    const update = bytes(DOC_UPDATE_CEILING_BYTES);
    const message = updateMessage(7, update, { passages: [{ blockId: 'b1', fieldKind: 'paragraph', text: 'hello' }], links: [{ blockId: 'b1', targetItemId: 'item-1', label: 'Item' }] });
    const encoded = encodeToNative(message);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    expect(encoded.frame.length).toBeLessThanOrEqual(MAX_UPDATE_FRAME_CHARS);
    const parsed = parseToNative(encoded.frame);
    expect(parsed.ok && parsed.message).toEqual(message);
    expect(parsed.ok && parsed.message.type === 'update' && bytesOf(parsed.message.updateBase64)).toEqual(update);
  });

  it('round-trips a full state at the state ceiling through both directions', () => {
    const state = bytes(DOC_STATE_CEILING_BYTES);
    const init: ToEditorMessage = { type: 'init', itemId: 'item-1', readOnly: false, stateBase64: updateToBase64(state) };
    const toEditor = encodeToEditor(init);
    expect(toEditor.ok && toEditor.frame.length).toBeLessThanOrEqual(MAX_STATE_FRAME_CHARS);
    const parsedInit = toEditor.ok ? parseToEditor(toEditor.frame) : null;
    expect(parsedInit?.ok && parsedInit.message).toEqual(init);

    const snapshot = encodeToNative(snapshotMessage(state, none));
    expect(snapshot.ok).toBe(true);
    const parsedSnapshot = snapshot.ok ? parseToNative(snapshot.frame) : null;
    expect(parsedSnapshot?.ok && parsedSnapshot.message.type === 'snapshot' && updateFromBase64(parsedSnapshot.message.stateBase64)).toEqual(state);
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

  it('refuses a payload one byte over each ceiling, at encode and at parse', () => {
    const tooBigUpdate = encodeToNative({ type: 'update', seq: 1, updateBase64: updateToBase64(bytes(DOC_UPDATE_CEILING_BYTES + 1)), ...none });
    expect(tooBigUpdate).toMatchObject({ ok: false, reason: 'payload-too-large' });
    const tooBigState = encodeToEditor({ type: 'init', itemId: 'i', readOnly: false, stateBase64: updateToBase64(bytes(DOC_STATE_CEILING_BYTES + 1)) });
    expect(tooBigState).toMatchObject({ ok: false, reason: 'payload-too-large' });
    const remote = encodeToEditor({ type: 'remote-update', updateBase64: updateToBase64(bytes(DOC_UPDATE_CEILING_BYTES + 1)) });
    expect(remote).toMatchObject({ ok: false, reason: 'payload-too-large' });
  });

  it('guards the raw frame length before parsing', () => {
    const huge = 'x'.repeat(MAX_STATE_FRAME_CHARS + 1);
    expect(parseToEditor(huge)).toMatchObject({ ok: false, reason: 'frame-too-large' });
    expect(parseToNative(huge)).toMatchObject({ ok: false, reason: 'frame-too-large' });
    // A control frame cannot carry a large payload either.
    expect(parseToNative(frame({ type: 'error', code: 'init-failed', message: 'y'.repeat(MAX_CONTROL_FRAME_CHARS) }))).toMatchObject({ ok: false, reason: 'frame-too-large' });
    expect(base64Length(DOC_UPDATE_CEILING_BYTES)).toBe(349528);
  });

  it('rejects malformed JSON, non-objects, non-strings and bad base64', () => {
    expect(parseToNative('{nope')).toMatchObject({ ok: false, reason: 'malformed' });
    expect(parseToNative('[]')).toMatchObject({ ok: false, reason: 'malformed' });
    expect(parseToNative(42)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(parseToNative(frame({ type: 'update', seq: 1, updateBase64: 'not base64!!', ...none }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToNative(frame({ type: 'update', seq: 1, updateBase64: 'abc', ...none }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToNative(frame({ type: 'update', seq: 1, updateBase64: '', ...none }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToNative(frame({ type: 'update', seq: -1, updateBase64: 'AAAA', ...none }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToNative(frame({ type: 'update', seq: 1, updateBase64: 'AAAA', passages: [{ blockId: 'b', fieldKind: 'nope', text: '' }], links: [] }))).toMatchObject({
      ok: false,
      reason: 'invalid-field',
    });
  });

  it('rejects an unsupported version and unknown types, and keeps directions apart', () => {
    expect(parseToNative(frame({ type: 'ready', protocol: 1 }, 2))).toMatchObject({ ok: false, reason: 'unsupported-version' });
    expect(parseToNative(JSON.stringify({ type: 'ready', protocol: 1 }))).toMatchObject({ ok: false, reason: 'unsupported-version' });
    expect(parseToNative(frame({ type: 'format-disk' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToNative(frame({ type: 'constructor' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToNative(frame({ type: 'init', itemId: 'i', readOnly: false, stateBase64: '' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToEditor(frame({ type: 'ready', protocol: 1 }))).toMatchObject({ ok: false, reason: 'unknown-type' });
  });

  it('round-trips every control message', () => {
    const toEditor: ToEditorMessage[] = [
      { type: 'init', itemId: 'item-1', readOnly: true, stateBase64: '' },
      { type: 'remote-update', updateBase64: 'AAAA' },
      { type: 'ack', seq: 3 },
      { type: 'save-state', state: 'pending-upload' },
      { type: 'set-read-only', readOnly: false },
      { type: 'request-snapshot' },
      { type: 'attachment-result', requestId: 'r1', ok: true, url: 'file:///data/a.png' },
      { type: 'attachment-result', requestId: 'r2', ok: false, reason: 'not downloaded' },
    ];
    for (const message of toEditor) {
      const encoded = encodeToEditor(message);
      expect(encoded.ok).toBe(true);
      const parsed = encoded.ok ? parseToEditor(encoded.frame) : null;
      expect(parsed?.ok && parsed.message).toEqual(message);
    }
    const toNative: ToNativeMessage[] = [
      { type: 'ready', protocol: BRIDGE_PROTOCOL_VERSION },
      { type: 'request-attachment', requestId: 'r1', attachmentId: 'att-1' },
      { type: 'open-link', targetItemId: 'item-2', targetBlockId: 'b9' },
      { type: 'error', code: 'update-too-large', message: 'too big' },
    ];
    for (const message of toNative) {
      const encoded = encodeToNative(message);
      expect(encoded.ok).toBe(true);
      const parsed = encoded.ok ? parseToNative(encoded.frame) : null;
      expect(parsed?.ok && parsed.message).toEqual(message);
    }
    expect(parseToEditor(frame({ type: 'save-state', state: 'lost' }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame({ type: 'attachment-result', requestId: 'r', ok: true }))).toMatchObject({ ok: false, reason: 'invalid-field' });
  });
});
