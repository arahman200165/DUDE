import { describe, expect, it } from 'vitest';
import {
  BRIDGE_INK_CANCEL_REASONS,
  BRIDGE_INK_STROKE_MAX_BYTES,
  BRIDGE_MAX_BATCH_UPDATES,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_STATE_CEILING_BYTES,
  BRIDGE_UPDATE_CEILING_BYTES,
  MAX_CONTROL_FRAME_CHARS,
  MAX_INK_FRAME_CHARS,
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
    expect(BRIDGE_PROTOCOL_VERSION).toBe(2);
    expect(parseToNative(frame({ type: 'ready', protocol: 1 }, 1))).toMatchObject({ ok: false, reason: 'unsupported-version' });
    expect(parseToNative(frame({ type: 'ready', protocol: 3 }, 3))).toMatchObject({ ok: false, reason: 'unsupported-version' });
    expect(parseToNative(frame({ type: 'ready', protocol: 2 }, '2'))).toMatchObject({ ok: false, reason: 'unsupported-version' });
    expect(parseToNative(JSON.stringify({ type: 'ready', protocol: 2 }))).toMatchObject({ ok: false, reason: 'unsupported-version' });
    expect(parseToNative(frame({ type: 'format-disk' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToNative(frame({ type: 'constructor' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToNative(frame({ type: 'init', itemId: 'i', readOnly: false, stateBase64: '' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToEditor(frame({ type: 'ready', protocol: 2 }))).toMatchObject({ ok: false, reason: 'unknown-type' });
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

describe('ink messages (protocol 2, PD-222)', () => {
  const stroke = (overrides: object = {}): object => ({ type: 'ink-stroke', blockId: 'blk1', strokeId: 's1', dataBase64: b64(300), color: '#112233', ...overrides });
  const toEditor: ToEditorMessage[] = [
    { type: 'ink-tool', active: true, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto' },
    { type: 'ink-tool', active: false, tool: 'lasso', brush: 'marker', size: 16, color: '#aabbccdd' },
    { type: 'ink-stroke', blockId: 'blk1', strokeId: 's1', dataBase64: b64(300) },
    { type: 'ink-stroke', blockId: 'blk1', strokeId: 's2', dataBase64: b64(1), color: 'auto' },
    { type: 'ink-cancel', blockId: 'blk1', strokeId: 's1', reason: 'palm' },
  ];
  const toNative: ToNativeMessage[] = [
    { type: 'ink-rect', blockId: 'blk1', visible: true, x: 16, y: -20.5, width: 340, height: 240, scale: 2.625 },
    { type: 'ink-rect', blockId: 'blk1', visible: false, x: 0, y: 0, width: 0, height: 0, scale: 1 },
    { type: 'ink-ack', blockId: 'blk1', strokeId: 's1' },
    { type: 'ink-cancel', blockId: 'blk1', strokeId: 's1', reason: 'limit' },
    { type: 'update-required', documentVersion: 3, supportedVersion: 2 },
  ];

  it('round-trips every ink message through its own direction only', () => {
    for (const message of toEditor) {
      const encoded = encodeToEditor(message);
      expect(encoded.ok).toBe(true);
      const parsed = encoded.ok ? parseToEditor(encoded.frame) : null;
      expect(parsed?.ok && parsed.message).toEqual(message);
      if (message.type !== 'ink-cancel') expect(encoded.ok && parseToNative(encoded.frame)).toMatchObject({ ok: false, reason: 'unknown-type' });
    }
    for (const message of toNative) {
      const encoded = encodeToNative(message);
      expect(encoded.ok).toBe(true);
      const parsed = encoded.ok ? parseToNative(encoded.frame) : null;
      expect(parsed?.ok && parsed.message).toEqual(message);
      if (message.type !== 'ink-cancel') expect(encoded.ok && parseToEditor(encoded.frame)).toMatchObject({ ok: false, reason: 'unknown-type' });
    }
    for (const reason of BRIDGE_INK_CANCEL_REASONS) expect(encodeToNative({ type: 'ink-cancel', blockId: 'b', strokeId: 's', reason }).ok).toBe(true);
  });

  it('carries a stroke at the stroke ceiling and refuses one byte more, at encode and parse', () => {
    const full = encodeToEditor({ type: 'ink-stroke', blockId: 'blk1', strokeId: 's1', dataBase64: b64(BRIDGE_INK_STROKE_MAX_BYTES) });
    expect(full.ok && full.frame.length).toBeLessThanOrEqual(MAX_INK_FRAME_CHARS);
    expect(full.ok).toBe(true);
    expect(encodeToEditor({ type: 'ink-stroke', blockId: 'blk1', strokeId: 's1', dataBase64: b64(BRIDGE_INK_STROKE_MAX_BYTES + 1) })).toMatchObject({ ok: false, reason: 'payload-too-large' });
    expect(parseToEditor(frame(stroke({ dataBase64: b64(BRIDGE_INK_STROKE_MAX_BYTES + 1) })))).toMatchObject({ ok: false, reason: 'payload-too-large' });
    // A control-sized message cannot smuggle a large payload.
    expect(parseToEditor(frame({ type: 'ink-tool', active: true, tool: 'pen', brush: 'marker', size: 2, color: 'auto', pad: 'x'.repeat(MAX_CONTROL_FRAME_CHARS) }))).toMatchObject({ ok: false, reason: 'frame-too-large' });
  });

  it('rejects wrong types, ranges and values field by field', () => {
    const bad: Array<[string, object]> = [
      ['ink-stroke blockId missing', stroke({ blockId: undefined })],
      ['ink-stroke blockId empty', stroke({ blockId: '' })],
      ['ink-stroke blockId number', stroke({ blockId: 7 })],
      ['ink-stroke blockId too long', stroke({ blockId: 'x'.repeat(129) })],
      ['ink-stroke strokeId missing', stroke({ strokeId: undefined })],
      ['ink-stroke empty data', stroke({ dataBase64: '' })],
      ['ink-stroke data not base64', stroke({ dataBase64: 'not base64!' })],
      ['ink-stroke data array', stroke({ dataBase64: [1, 2] })],
      ['ink-stroke colour name', stroke({ color: 'red' })],
      ['ink-stroke colour short hex', stroke({ color: '#fff' })],
      ['ink-stroke colour injection', stroke({ color: '#112233;fill:url(x)' })],
      ['ink-stroke unknown field', stroke({ extra: 1 })],
      ['ink-tool tool', { type: 'ink-tool', active: true, tool: 'laser', brush: 'marker', size: 2, color: 'auto' }],
      ['ink-tool brush', { type: 'ink-tool', active: true, tool: 'pen', brush: 'airbrush', size: 2, color: 'auto' }],
      ['ink-tool size zero', { type: 'ink-tool', active: true, tool: 'pen', brush: 'marker', size: 0, color: 'auto' }],
      ['ink-tool size huge', { type: 'ink-tool', active: true, tool: 'pen', brush: 'marker', size: 1e9, color: 'auto' }],
      ['ink-tool size string', { type: 'ink-tool', active: true, tool: 'pen', brush: 'marker', size: '2', color: 'auto' }],
      ['ink-tool active string', { type: 'ink-tool', active: 'yes', tool: 'pen', brush: 'marker', size: 2, color: 'auto' }],
      ['ink-tool colour missing', { type: 'ink-tool', active: true, tool: 'pen', brush: 'marker', size: 2 }],
      ['ink-tool unknown field', { type: 'ink-tool', active: true, tool: 'pen', brush: 'marker', size: 2, color: 'auto', pressure: 1 }],
      ['ink-cancel reason', { type: 'ink-cancel', blockId: 'b', strokeId: 's', reason: 'because' }],
      ['ink-cancel reason prototype key', { type: 'ink-cancel', blockId: 'b', strokeId: 's', reason: 'constructor' }],
      ['ink-cancel unknown field', { type: 'ink-cancel', blockId: 'b', strokeId: 's', reason: 'palm', note: 'x' }],
    ];
    for (const [label, message] of bad) expect(parseToEditor(frame(message)), label).toMatchObject({ ok: false, reason: 'invalid-field' });
    const badNative: Array<[string, object]> = [
      ['ink-rect NaN-like string', { type: 'ink-rect', blockId: 'b', visible: true, x: '1', y: 0, width: 1, height: 1, scale: 1 }],
      ['ink-rect negative width', { type: 'ink-rect', blockId: 'b', visible: true, x: 0, y: 0, width: -1, height: 1, scale: 1 }],
      ['ink-rect huge x', { type: 'ink-rect', blockId: 'b', visible: true, x: 1e12, y: 0, width: 1, height: 1, scale: 1 }],
      ['ink-rect zero scale', { type: 'ink-rect', blockId: 'b', visible: true, x: 0, y: 0, width: 1, height: 1, scale: 0 }],
      ['ink-rect visible missing', { type: 'ink-rect', blockId: 'b', x: 0, y: 0, width: 1, height: 1, scale: 1 }],
      ['ink-rect unknown field', { type: 'ink-rect', blockId: 'b', visible: true, x: 0, y: 0, width: 1, height: 1, scale: 1, dpr: 2 }],
      ['ink-ack no stroke', { type: 'ink-ack', blockId: 'b' }],
      ['ink-ack unknown field', { type: 'ink-ack', blockId: 'b', strokeId: 's', seq: 1 }],
      ['update-required negative', { type: 'update-required', documentVersion: -1, supportedVersion: 2 }],
      ['update-required fraction', { type: 'update-required', documentVersion: 2.5, supportedVersion: 2 }],
      ['update-required missing', { type: 'update-required', documentVersion: 3 }],
      ['update-required unknown field', { type: 'update-required', documentVersion: 3, supportedVersion: 2, reason: 'x' }],
    ];
    for (const [label, message] of badNative) expect(parseToNative(frame(message)), label).toMatchObject({ ok: false, reason: 'invalid-field' });
  });

  it('survives non-finite numbers, hostile JSON shapes and unknown ink types without throwing', () => {
    // JSON has no NaN or Infinity: a sender's NaN becomes null and is refused.
    const nan = JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, type: 'ink-rect', blockId: 'b', visible: true, x: NaN, y: 0, width: 1, height: 1, scale: Infinity });
    expect(parseToNative(nan)).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(encodeToNative({ type: 'ink-rect', blockId: 'b', visible: true, x: NaN, y: 0, width: 1, height: 1, scale: 1 })).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame({ type: 'ink-erase', blockId: 'b' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToNative(frame({ type: '__proto__' }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    const hostile = ['{"v":2,"type":"ink-ack","blockId":{"a":1},"strokeId":"s"}', '{"v":2,"type":"ink-ack","blockId":["b"],"strokeId":"s"}', '{"v":2,"type":"ink-ack","blockId":null,"strokeId":"s"}', '{"v":2,"type":"ink-ack","__proto__":{"x":1},"blockId":"b","strokeId":"s"}', '{"v":2,"type":["ink-ack"]}', '{"v":2}', 'null', '"ink-ack"'];
    for (const raw of hostile) expect(parseToNative(raw).ok, raw).toBe(false);
  });

  it('fuzzes random corruptions of valid ink frames: never throws, and any accepted frame passes validation again', () => {
    let seed = 0x1234abcd;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const valid = [...toEditor.map(m => encodeToEditor(m)), ...toNative.map(m => encodeToNative(m))].flatMap(e => (e.ok ? [e.frame] : []));
    let accepted = 0;
    for (let i = 0; i < 2000; i++) {
      const original = valid[Math.floor(next() * valid.length)]!;
      const chars = original.split('');
      const edits = 1 + Math.floor(next() * 3);
      for (let k = 0; k < edits; k++) {
        const at = Math.floor(next() * chars.length);
        const roll = next();
        if (roll < 0.4) chars[at] = String.fromCharCode(32 + Math.floor(next() * 95));
        else if (roll < 0.7) chars.splice(at, 1);
        else chars.splice(at, 0, '"{}[],:0e-'[Math.floor(next() * 10)]!);
      }
      const mutated = chars.join('');
      for (const parse of [parseToEditor, parseToNative]) {
        const result = parse(mutated);
        if (result.ok) {
          accepted++;
          expect(parse(JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, ...result.message })).ok).toBe(true);
        }
      }
    }
    expect(accepted).toBeLessThan(4000);
  });
});
