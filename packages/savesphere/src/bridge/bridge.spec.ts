import { describe, expect, it } from 'vitest';
import {
  BRIDGE_MAX_BATCH_UPDATES,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_STATE_CEILING_BYTES,
  BRIDGE_UPDATE_CEILING_BYTES,
  MAX_CONTROL_FRAME_CHARS,
  MAX_STATE_FRAME_CHARS,
  MAX_UPDATE_FRAME_CHARS,
  base64Length,
  base64ToBytes,
  bytesOf,
  bytesToBase64,
  encodeToEditor,
  encodeToNative,
  parseToEditor,
  parseToNative,
  snapshotMessage,
  updateMessage,
  type ToEditorMessage,
  type ToNativeMessage,
} from './index.js';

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
const b64 = (length: number): string => bytesToBase64(bytes(length));

describe('hand-written base64', () => {
  it('matches Buffer for every length from 0 to 40 and for a large buffer, and decodes it back', () => {
    for (let length = 0; length <= 40; length++) {
      const data = bytes(length);
      const text = bytesToBase64(data);
      expect(text).toBe(Buffer.from(data).toString('base64'));
      expect(base64ToBytes(text)).toEqual(data);
    }
    const big = bytes(BRIDGE_STATE_CEILING_BYTES);
    expect(bytesToBase64(big)).toBe(Buffer.from(big).toString('base64'));
    expect(base64ToBytes(bytesToBase64(big))).toEqual(big);
  });

  it('refuses text that is not canonical base64', () => {
    expect(() => base64ToBytes('abc')).toThrow();
    expect(() => base64ToBytes('ab!d')).toThrow();
    expect(() => base64ToBytes('aécd')).toThrow();
    expect(base64Length(BRIDGE_UPDATE_CEILING_BYTES)).toBe(349528);
  });
});

describe('bridge protocol', () => {
  it('round-trips an update at the update ceiling through the native direction', () => {
    const update = bytes(BRIDGE_UPDATE_CEILING_BYTES);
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
    const state = bytes(BRIDGE_STATE_CEILING_BYTES);
    const init: ToEditorMessage = { type: 'init', itemId: 'item-1', readOnly: false, stateBase64: bytesToBase64(state) };
    const toEditor = encodeToEditor(init);
    expect(toEditor.ok && toEditor.frame.length).toBeLessThanOrEqual(MAX_STATE_FRAME_CHARS);
    const parsedInit = toEditor.ok ? parseToEditor(toEditor.frame) : null;
    expect(parsedInit?.ok && parsedInit.message).toEqual(init);
    const remote = encodeToEditor({ type: 'remote-state', stateBase64: bytesToBase64(state) });
    expect(remote.ok).toBe(true);
    const snapshot = encodeToNative(snapshotMessage(state, none));
    expect(snapshot.ok).toBe(true);
    const parsedSnapshot = snapshot.ok ? parseToNative(snapshot.frame) : null;
    expect(parsedSnapshot?.ok && parsedSnapshot.message.type === 'snapshot' && bytesOf(parsedSnapshot.message.stateBase64)).toEqual(state);
  });

  it('refuses a payload one byte over each ceiling, at encode and at parse', () => {
    expect(encodeToNative({ type: 'update', seq: 1, updateBase64: b64(BRIDGE_UPDATE_CEILING_BYTES + 1), ...none })).toMatchObject({ ok: false, reason: 'payload-too-large' });
    expect(encodeToEditor({ type: 'init', itemId: 'i', readOnly: false, stateBase64: b64(BRIDGE_STATE_CEILING_BYTES + 1) })).toMatchObject({ ok: false, reason: 'payload-too-large' });
    expect(encodeToEditor({ type: 'remote-update', updateBase64: b64(BRIDGE_UPDATE_CEILING_BYTES + 1) })).toMatchObject({ ok: false, reason: 'payload-too-large' });
    expect(encodeToEditor({ type: 'remote-state', stateBase64: b64(BRIDGE_STATE_CEILING_BYTES + 1) })).toMatchObject({ ok: false, reason: 'payload-too-large' });
    expect(parseToEditor(frame({ type: 'remote-update', updateBase64: b64(BRIDGE_UPDATE_CEILING_BYTES + 1) }))).toMatchObject({ ok: false, reason: 'payload-too-large' });
  });

  it('carries an ordered batch of updates and bounds it per update, in total and by count', () => {
    const updates = [b64(10), b64(BRIDGE_UPDATE_CEILING_BYTES), b64(3)];
    const encoded = encodeToEditor({ type: 'remote-updates', updates });
    expect(encoded.ok).toBe(true);
    const parsed = encoded.ok ? parseToEditor(encoded.frame) : null;
    expect(parsed?.ok && parsed.message).toEqual({ type: 'remote-updates', updates });
    // 16 updates of the ceiling fill the state ceiling exactly; one more byte does not fit.
    const full = Array.from({ length: BRIDGE_STATE_CEILING_BYTES / BRIDGE_UPDATE_CEILING_BYTES }, () => b64(BRIDGE_UPDATE_CEILING_BYTES));
    expect(encodeToEditor({ type: 'remote-updates', updates: full }).ok).toBe(true);
    expect(encodeToEditor({ type: 'remote-updates', updates: [...full, b64(1)] })).toMatchObject({ ok: false, reason: 'payload-too-large' });
    expect(encodeToEditor({ type: 'remote-updates', updates: [b64(BRIDGE_UPDATE_CEILING_BYTES + 1)] })).toMatchObject({ ok: false, reason: 'payload-too-large' });
    expect(encodeToEditor({ type: 'remote-updates', updates: Array.from({ length: BRIDGE_MAX_BATCH_UPDATES + 1 }, () => 'AAAA') })).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame({ type: 'remote-updates', updates: [] }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame({ type: 'remote-updates', updates: [''] }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame({ type: 'remote-updates', updates: [1] }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame({ type: 'remote-updates', updates: 'AAAA' }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame({ type: 'remote-updates', updates: ['not base64'] }))).toMatchObject({ ok: false, reason: 'invalid-field' });
  });

  it('carries derived data beyond an update frame allowance and validates it', () => {
    const passages = Array.from({ length: 40 }, (_, i) => ({ blockId: `b${i}`, fieldKind: 'paragraph' as const, text: 'x'.repeat(50_000) }));
    const message: ToNativeMessage = { type: 'derived', passages, links: [{ blockId: 'b1', targetItemId: 'item-2', targetBlockId: 'b9' }] };
    const encoded = encodeToNative(message);
    expect(encoded.ok).toBe(true);
    expect(encoded.ok && encoded.frame.length).toBeGreaterThan(MAX_UPDATE_FRAME_CHARS - 1024 * 1024);
    const parsed = encoded.ok ? parseToNative(encoded.frame) : null;
    expect(parsed?.ok && parsed.message).toEqual(message);
    expect(parseToNative(frame({ type: 'derived', passages: [{ blockId: 'b', fieldKind: 'nope', text: '' }], links: [] }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToNative(frame({ type: 'derived', passages: [] }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame({ type: 'derived', ...none }))).toMatchObject({ ok: false, reason: 'unknown-type' });
  });

  it('guards the raw frame length before parsing', () => {
    const huge = 'x'.repeat(MAX_STATE_FRAME_CHARS + 1);
    expect(parseToEditor(huge)).toMatchObject({ ok: false, reason: 'frame-too-large' });
    expect(parseToNative(huge)).toMatchObject({ ok: false, reason: 'frame-too-large' });
    // A control frame cannot carry a large payload either.
    expect(parseToNative(frame({ type: 'error', code: 'init-failed', message: 'y'.repeat(MAX_CONTROL_FRAME_CHARS) }))).toMatchObject({ ok: false, reason: 'frame-too-large' });
  });

  it('rejects malformed JSON, non-objects, non-strings and bad base64', () => {
    expect(parseToNative('{nope')).toMatchObject({ ok: false, reason: 'malformed' });
    expect(parseToNative('[]')).toMatchObject({ ok: false, reason: 'malformed' });
    expect(parseToNative(42)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(parseToNative(frame({ type: 'update', seq: 1, updateBase64: 'not base64!!', ...none }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToNative(frame({ type: 'update', seq: 1, updateBase64: 'abc', ...none }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToNative(frame({ type: 'update', seq: 1, updateBase64: '', ...none }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToNative(frame({ type: 'update', seq: -1, updateBase64: 'AAAA', ...none }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToNative(frame({ type: 'update', seq: 1, updateBase64: 'AAAA', passages: [{ blockId: 'b', fieldKind: 'nope', text: '' }], links: [] }))).toMatchObject({ ok: false, reason: 'invalid-field' });
  });

  it('rejects an unsupported version and unknown types, and keeps directions apart', () => {
    expect(parseToNative(frame({ type: 'ready', protocol: 1 }, 2))).toMatchObject({ ok: false, reason: 'unsupported-version' });
    expect(parseToNative(JSON.stringify({ type: 'ready', protocol: 1 }))).toMatchObject({ ok: false, reason: 'unsupported-version' });
    expect(parseToNative(frame({ type: 'format-disk' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToNative(frame({ type: 'constructor' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToNative(frame({ type: 'init', itemId: 'i', readOnly: false, stateBase64: '' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToEditor(frame({ type: 'ready', protocol: 1 }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToEditor(frame({ type: 'remote-updates', updates: ['AAAA'] }))).toMatchObject({ ok: true });
    expect(parseToNative(frame({ type: 'remote-updates', updates: ['AAAA'] }))).toMatchObject({ ok: false, reason: 'unknown-type' });
  });

  it('round-trips every control message', () => {
    const toEditor: ToEditorMessage[] = [
      { type: 'init', itemId: 'item-1', readOnly: true, stateBase64: '' },
      { type: 'remote-update', updateBase64: 'AAAA' },
      { type: 'remote-updates', updates: ['AAAA', 'AAE='] },
      { type: 'remote-state', stateBase64: 'AAAA' },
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
      { type: 'derived', passages: [{ blockId: 'b1', fieldKind: 'heading', text: 'T' }], links: [] },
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
