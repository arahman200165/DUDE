import { describe, expect, it } from 'vitest';
import {
  BRIDGE_IMAGE_CHUNK_BYTES,
  BRIDGE_IMAGE_ERRORS,
  BRIDGE_IMAGE_MAX_BYTES,
  BRIDGE_IMAGE_MAX_CHUNKS,
  BRIDGE_IMAGE_TYPES,
  BRIDGE_INK_CANCEL_REASONS,
  BRIDGE_INK_MAX_POINTER_SAMPLES,
  BRIDGE_INK_MAX_POINTS,
  BRIDGE_INK_STROKE_MAX_BYTES,
  BRIDGE_MAX_BATCH_UPDATES,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_RECOGNIZE_ERRORS,
  BRIDGE_RECOGNIZE_MAX_STROKES,
  BRIDGE_RECOGNIZE_MAX_TOTAL_POINTS,
  BRIDGE_STATE_CEILING_BYTES,
  BRIDGE_UPDATE_CEILING_BYTES,
  MAX_CONTROL_FRAME_CHARS,
  MAX_IMAGE_FRAME_CHARS,
  MAX_INK_COLUMNS_FRAME_CHARS,
  MAX_INK_FRAME_CHARS,
  MAX_INK_POINTER_FRAME_CHARS,
  MAX_RECOGNIZE_FRAME_CHARS,
  MAX_RECOGNIZE_RESULT_FRAME_CHARS,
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

const columns = (overrides: object = {}): ToEditorMessage =>
  ({
    type: 'ink-stroke-columns', blockId: 'blk1', strokeId: 's1', tool: 'pen', brush: 'pressure-pen', size: 2.4, startTime: 1_765_000_000_000, count: 3,
    x: [1, 2.5, 4], y: [5, 5.25, 6], t: [0, 8, 17], pressure: [0.1, 0.5, 0.2], tilt: [0.3, 0.3, 0.31], orientation: [1, 1.1, 6.2832],
    ...overrides,
  }) as ToEditorMessage;

describe('ink messages (protocol 2, PD-222)', () => {
  const stroke = (overrides: object = {}): object => ({ type: 'ink-stroke', blockId: 'blk1', strokeId: 's1', dataBase64: b64(300), color: '#112233', ...overrides });
  const toEditor: ToEditorMessage[] = [
    { type: 'ink-tool', active: true, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto' },
    { type: 'ink-tool', active: false, tool: 'lasso', brush: 'marker', size: 16, color: '#aabbccdd' },
    { type: 'ink-stroke', blockId: 'blk1', strokeId: 's1', dataBase64: b64(300) },
    { type: 'ink-stroke', blockId: 'blk1', strokeId: 's2', dataBase64: b64(1), color: 'auto' },
    { type: 'ink-cancel', blockId: 'blk1', strokeId: 's1', reason: 'palm' },
    columns(),
    columns({ count: 1, x: [1], y: [2], t: [0], pressure: [0.5], tilt: [0], orientation: [0], color: '#11223344', truncated: true }),
    { type: 'ink-pointer', blockId: 'blk1', phase: 'down', x: [10.5], y: [20] },
    { type: 'ink-pointer', blockId: 'blk1', phase: 'cancel', x: [], y: [] },
    { type: 'ink-command', command: 'undo' },
    { type: 'ink-command', command: 'set-paper', paper: 'ruled' },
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
    expect(parseToEditor(frame({ type: 'ink-command', command: 'undo', pad: 'x'.repeat(MAX_CONTROL_FRAME_CHARS) }))).toMatchObject({ ok: false, reason: 'frame-too-large' });
  });

  it('carries a full 12,000-point stroke of full-precision floats within its frame limit, and refuses one point more', () => {
    const n = BRIDGE_INK_MAX_POINTS;
    const full = (count: number): ToEditorMessage => {
      const col = (f: (i: number) => number): number[] => Array.from({ length: count }, (_, i) => f(i));
      return columns({
        count, x: col(i => 100.123456789012 + i / 7), y: col(i => 200.123456789012 + i / 3), t: col(i => i * 4), pressure: col(i => 0.123456789012345), tilt: col(() => 0.7123456789012345), orientation: col(() => 3.1234567890123),
      });
    };
    const encoded = encodeToEditor(full(n));
    expect(encoded.ok && encoded.frame.length).toBeLessThanOrEqual(MAX_INK_COLUMNS_FRAME_CHARS);
    expect(encoded.ok).toBe(true);
    expect(encodeToEditor(full(n + 1))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(encodeToEditor(full(n)).ok && parseToEditor((encodeToEditor(full(n)) as { frame: string }).frame).ok).toBe(true);
    const pointers = Array.from({ length: BRIDGE_INK_MAX_POINTER_SAMPLES }, (_, i) => 100.123456789012 + i);
    const pointerFrame = encodeToEditor({ type: 'ink-pointer', blockId: 'blk1', phase: 'move', x: pointers, y: pointers });
    expect(pointerFrame.ok && pointerFrame.frame.length).toBeLessThanOrEqual(MAX_INK_POINTER_FRAME_CHARS);
    expect(pointerFrame.ok).toBe(true);
    const over = Array.from({ length: BRIDGE_INK_MAX_POINTER_SAMPLES + 1 }, () => 1);
    expect(encodeToEditor({ type: 'ink-pointer', blockId: 'blk1', phase: 'move', x: over, y: over })).toMatchObject({ ok: false, reason: 'invalid-field' });
  });

  it('rejects malformed ink-stroke-columns, ink-pointer and ink-command frames field by field', () => {
    const c = (overrides: object): object => ({ ...(columns() as object), ...overrides });
    const short = [1, 2];
    const bad: Array<[string, object]> = [
      ['columns count zero', c({ count: 0, x: [], y: [], t: [], pressure: [], tilt: [], orientation: [] })],
      ['columns count fraction', c({ count: 2.5 })],
      ['columns count string', c({ count: '3' })],
      ['columns count over the cap', c({ count: BRIDGE_INK_MAX_POINTS + 1 })],
      ['columns x too short', c({ x: short })],
      ['columns y too long', c({ y: [1, 2, 3, 4] })],
      ['columns t too short', c({ t: short })],
      ['columns pressure too short', c({ pressure: short })],
      ['columns tilt too short', c({ tilt: short })],
      ['columns orientation too short', c({ orientation: short })],
      ['columns x not an array', c({ x: '1,2,3' })],
      ['columns x null entry', c({ x: [1, null, 3] })],
      ['columns x string entry', c({ x: [1, '2', 3] })],
      ['columns x huge', c({ x: [1, 1e9, 3] })],
      ['columns t fraction', c({ t: [0, 1.5, 2] })],
      ['columns t decreasing', c({ t: [0, 8, 7] })],
      ['columns t negative', c({ t: [-1, 8, 9] })],
      ['columns t over int32', c({ t: [0, 1, 2 ** 31] })],
      ['columns t huge gap', c({ t: [0, 1, 2_000_000_000] })],
      ['columns pressure over 1', c({ pressure: [0.1, 1.2, 0.2] })],
      ['columns pressure negative', c({ pressure: [-0.1, 0.5, 0.2] })],
      ['columns tilt over PI/2', c({ tilt: [0, 1.7, 0] })],
      ['columns orientation over 2 PI', c({ orientation: [0, 7, 0] })],
      ['columns tool', c({ tool: 'eraser' })],
      ['columns brush', c({ brush: 'airbrush' })],
      ['columns size zero', c({ size: 0 })],
      ['columns startTime negative', c({ startTime: -1 })],
      ['columns startTime string', c({ startTime: '1' })],
      ['columns colour name', c({ color: 'red' })],
      ['columns colour injection', c({ color: '#112233;fill:url(x)' })],
      ['columns truncated string', c({ truncated: 'yes' })],
      ['columns blockId missing', c({ blockId: undefined })],
      ['columns strokeId empty', c({ strokeId: '' })],
      ['columns unknown field', c({ dataBase64: 'AAAA' })],
      ['pointer phase', { type: 'ink-pointer', blockId: 'b', phase: 'hover', x: [], y: [] }],
      ['pointer unequal columns', { type: 'ink-pointer', blockId: 'b', phase: 'move', x: [1, 2], y: [1] }],
      ['pointer x not numbers', { type: 'ink-pointer', blockId: 'b', phase: 'move', x: ['1'], y: [1] }],
      ['pointer x NaN as null', { type: 'ink-pointer', blockId: 'b', phase: 'move', x: [null], y: [1] }],
      ['pointer huge', { type: 'ink-pointer', blockId: 'b', phase: 'move', x: [1e9], y: [1] }],
      ['pointer blockId missing', { type: 'ink-pointer', phase: 'move', x: [1], y: [1] }],
      ['pointer unknown field', { type: 'ink-pointer', blockId: 'b', phase: 'move', x: [1], y: [1], pressure: [1] }],
      ['command unknown', { type: 'ink-command', command: 'format-disk' }],
      ['command prototype key', { type: 'ink-command', command: 'constructor' }],
      ['command set-paper without paper', { type: 'ink-command', command: 'set-paper' }],
      ['command undo with paper', { type: 'ink-command', command: 'undo', paper: 'grid' }],
      ['command paper name', { type: 'ink-command', command: 'set-paper', paper: 'lined' }],
      ['command paper null', { type: 'ink-command', command: 'set-paper', paper: null }],
      ['command unknown field', { type: 'ink-command', command: 'undo', blockId: 'b' }],
    ];
    for (const [label, message] of bad) expect(parseToEditor(frame(message)), label).toMatchObject({ ok: false, reason: 'invalid-field' });
    for (const name of ['ink-stroke-columns', 'ink-pointer', 'ink-command']) expect(parseToNative(frame({ type: name })), name).toMatchObject({ ok: false, reason: 'unknown-type' });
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

describe('image messages (protocol 2, PD-223, PD-236)', () => {
  const SHA = 'ab'.repeat(32);
  const chunk = (overrides: object = {}, size = 1000): object => ({
    type: 'image-data', requestId: 'r1', sha256: SHA, mime: 'image/png', index: 0, count: 1, totalBytes: size, dataBase64: b64(size), ...overrides,
  });

  it('round-trips the request, the data frames and the error, each in its own direction only', () => {
    const request = encodeToNative({ type: 'image-request', requestId: 'r1', sha256: SHA });
    expect(request.ok && parseToNative(request.frame)).toMatchObject({ ok: true, message: { type: 'image-request', sha256: SHA } });
    expect(request.ok && parseToEditor(request.frame)).toMatchObject({ ok: false, reason: 'unknown-type' });
    for (const mime of BRIDGE_IMAGE_TYPES) {
      const data = encodeToEditor(chunk({ mime }) as ToEditorMessage);
      expect(data.ok && parseToEditor(data.frame)).toMatchObject({ ok: true, message: { type: 'image-data', mime } });
      expect(data.ok && parseToNative(data.frame)).toMatchObject({ ok: false, reason: 'unknown-type' });
    }
    for (const reason of BRIDGE_IMAGE_ERRORS) expect(encodeToEditor({ type: 'image-error', requestId: 'r1', reason }).ok).toBe(true);
    expect(encodeToEditor({ type: 'insert-image', sha256: SHA, alt: 'A cat' }).ok).toBe(true);
    expect(encodeToEditor({ type: 'insert-image', sha256: SHA }).ok).toBe(true);
  });

  it('carries a whole 50 MiB image as full chunks plus a last one, and fits every frame in its own limit', () => {
    expect(BRIDGE_IMAGE_MAX_CHUNKS).toBe(100);
    const full = encodeToEditor(chunk({ index: 0, count: BRIDGE_IMAGE_MAX_CHUNKS, totalBytes: BRIDGE_IMAGE_MAX_BYTES, dataBase64: b64(BRIDGE_IMAGE_CHUNK_BYTES) }) as ToEditorMessage);
    expect(full.ok && full.frame.length).toBeLessThanOrEqual(MAX_IMAGE_FRAME_CHARS);
    expect(full.ok).toBe(true);
    const lastSize = BRIDGE_IMAGE_MAX_BYTES - (BRIDGE_IMAGE_MAX_CHUNKS - 1) * BRIDGE_IMAGE_CHUNK_BYTES;
    expect(encodeToEditor(chunk({ index: BRIDGE_IMAGE_MAX_CHUNKS - 1, count: BRIDGE_IMAGE_MAX_CHUNKS, totalBytes: BRIDGE_IMAGE_MAX_BYTES, dataBase64: b64(lastSize) }) as ToEditorMessage).ok).toBe(true);
    // A multi-chunk image: the first chunk must be exactly the chunk size, the last exactly what is left.
    const total = BRIDGE_IMAGE_CHUNK_BYTES + 10;
    expect(encodeToEditor(chunk({ index: 0, count: 2, totalBytes: total, dataBase64: b64(BRIDGE_IMAGE_CHUNK_BYTES) }) as ToEditorMessage).ok).toBe(true);
    expect(encodeToEditor(chunk({ index: 1, count: 2, totalBytes: total, dataBase64: b64(10) }) as ToEditorMessage).ok).toBe(true);
    expect(encodeToEditor(chunk({ index: 1, count: 2, totalBytes: total, dataBase64: b64(11) }) as ToEditorMessage)).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(encodeToEditor(chunk({ index: 0, count: 2, totalBytes: total, dataBase64: b64(BRIDGE_IMAGE_CHUNK_BYTES - 1) }) as ToEditorMessage)).toMatchObject({ ok: false, reason: 'invalid-field' });
  });

  it('refuses a chunk over the chunk size, an image over 50 MiB and a frame padded past its limit', () => {
    expect(parseToEditor(frame(chunk({ dataBase64: b64(BRIDGE_IMAGE_CHUNK_BYTES + 1), totalBytes: BRIDGE_IMAGE_CHUNK_BYTES + 1, count: 2 })))).toMatchObject({ ok: false, reason: 'payload-too-large' });
    expect(parseToEditor(frame(chunk({ totalBytes: BRIDGE_IMAGE_MAX_BYTES + 1, count: BRIDGE_IMAGE_MAX_CHUNKS + 1 })))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame(chunk({ pad: 'x'.repeat(MAX_IMAGE_FRAME_CHARS) })))).toMatchObject({ ok: false, reason: 'frame-too-large' });
    expect(parseToNative(frame({ type: 'image-request', requestId: 'r', sha256: SHA, pad: 'x'.repeat(MAX_CONTROL_FRAME_CHARS) }))).toMatchObject({ ok: false, reason: 'frame-too-large' });
  });

  it('rejects malformed image frames field by field', () => {
    const cases: Array<[string, object]> = [
      ['svg', chunk({ mime: 'image/svg+xml' })],
      ['html', chunk({ mime: 'text/html' })],
      ['mime case', chunk({ mime: 'IMAGE/PNG' })],
      ['mime prototype key', chunk({ mime: 'constructor' })],
      ['sha upper case', chunk({ sha256: SHA.toUpperCase() })],
      ['sha short', chunk({ sha256: SHA.slice(1) })],
      ['sha path', chunk({ sha256: '../'.repeat(21) + 'a' })],
      ['request id empty', chunk({ requestId: '' })],
      ['request id number', chunk({ requestId: 7 })],
      ['index negative', chunk({ index: -1 })],
      ['index fractional', chunk({ index: 0.5 })],
      ['index past count', chunk({ index: 1, count: 1 })],
      ['count zero', chunk({ count: 0 })],
      ['count disagrees with total', chunk({ count: 3 })],
      ['total zero', chunk({ totalBytes: 0 })],
      ['total NaN', chunk({ totalBytes: 'NaN' })],
      ['data empty', chunk({ dataBase64: '' })],
      ['data not base64', chunk({ dataBase64: '@@@@' })],
      ['data not a string', chunk({ dataBase64: [1, 2, 3] })],
      ['unknown field', chunk({ blockId: 'b' })],
    ];
    for (const [name, message] of cases) expect(parseToEditor(frame(message)), name).toMatchObject({ ok: false });
    const errors: Array<[string, object]> = [
      ['reason unknown', { type: 'image-error', requestId: 'r', reason: 'because' }],
      ['reason prototype key', { type: 'image-error', requestId: 'r', reason: 'toString' }],
      ['reason missing', { type: 'image-error', requestId: 'r' }],
      ['unknown field', { type: 'image-error', requestId: 'r', reason: 'type', sha256: SHA }],
      ['insert sha', { type: 'insert-image', sha256: 'zz' }],
      ['insert alt number', { type: 'insert-image', sha256: SHA, alt: 3 }],
      ['insert alt long', { type: 'insert-image', sha256: SHA, alt: 'x'.repeat(1001) }],
      ['insert unknown field', { type: 'insert-image', sha256: SHA, width: 40 }],
    ];
    for (const [name, message] of errors) expect(parseToEditor(frame(message)), name).toMatchObject({ ok: false, reason: 'invalid-field' });
    const requests: Array<[string, object]> = [
      ['no sha', { type: 'image-request', requestId: 'r' }],
      ['sha url', { type: 'image-request', requestId: 'r', sha256: 'https://x.test/a.png' }],
      ['no id', { type: 'image-request', sha256: SHA }],
      ['unknown field', { type: 'image-request', requestId: 'r', sha256: SHA, itemId: 'other' }],
    ];
    for (const [name, message] of requests) expect(parseToNative(frame(message)), name).toMatchObject({ ok: false, reason: 'invalid-field' });
    for (const name of ['image-data', 'image-error', 'insert-image']) expect(parseToNative(frame({ type: name })), name).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToEditor(frame({ type: 'image-request', requestId: 'r', sha256: SHA }))).toMatchObject({ ok: false, reason: 'unknown-type' });
  });
});

describe('scroll-to-block (search jump, PD-232)', () => {
  it('goes to the editor only, with exactly a block ID', () => {
    const sent = encodeToEditor({ type: 'scroll-to-block', blockId: 'blk-1' });
    expect(sent.ok && parseToEditor(sent.frame)).toMatchObject({ ok: true, message: { type: 'scroll-to-block', blockId: 'blk-1' } });
    expect(sent.ok && parseToNative(sent.frame)).toMatchObject({ ok: false, reason: 'unknown-type' });
  });

  it('refuses a missing, empty, non-string or over-long ID and unknown fields', () => {
    for (const [name, message] of [['none', {}], ['empty', { blockId: '' }], ['number', { blockId: 3 }], ['long', { blockId: 'x'.repeat(2000) }], ['extra', { blockId: 'b', offset: 5 }]] as const) {
      expect(parseToEditor(JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, type: 'scroll-to-block', ...message })), name).toMatchObject({ ok: false, reason: 'invalid-field' });
    }
  });
});

describe('handwriting recognition messages (protocol 2, PD-224, Milestone 973)', () => {
  const stroke = (id: string, overrides: object = {}): object => ({ id, x: [1, 2, 3], y: [4, 5, 6], t: [0, 5, 9], startTime: 1000, ...overrides });
  const request = (overrides: object = {}): object => ({ type: 'recognize-request', requestId: 'r1', blockId: 'blk1', strokes: [stroke('s1'), stroke('s2', { startTime: 1200 })], width: 600, height: 300, ...overrides });
  const result = (overrides: object = {}): object => ({ type: 'recognize-result', requestId: 'r1', lines: [{ text: 'hello' }, { text: 'world' }], ...overrides });

  it('round-trips the request, the status request, the result and the status, each in its own direction only', () => {
    const toNative = [request(), { type: 'recognizer-status-request' }] as ToNativeMessage[];
    for (const message of toNative) {
      const encoded = encodeToNative(message);
      expect(encoded.ok).toBe(true);
      expect(encoded.ok && parseToNative(encoded.frame)).toMatchObject({ ok: true, message });
      expect(encoded.ok && parseToEditor(encoded.frame)).toMatchObject({ ok: false, reason: 'unknown-type' });
    }
    const toEditor = [
      result(), result({ lines: [] }), result({ lines: undefined, error: 'needs-consent' }),
      { type: 'recognizer-status', state: 'ready' }, { type: 'recognizer-status', state: 'needs-consent', modelBytes: 20_000_000 }, { type: 'recognizer-status', state: 'downloading' }, { type: 'recognizer-status', state: 'unavailable' },
    ] as ToEditorMessage[];
    for (const message of toEditor) {
      const encoded = encodeToEditor(message);
      expect(encoded.ok, JSON.stringify(message)).toBe(true);
      // The frame is JSON, so a key the message holds as `undefined` is simply absent when parsed.
      expect(encoded.ok && parseToEditor(encoded.frame)).toMatchObject({ ok: true, message: JSON.parse(JSON.stringify(message)) });
      expect(encoded.ok && parseToNative(encoded.frame)).toMatchObject({ ok: false, reason: 'unknown-type' });
    }
    for (const error of BRIDGE_RECOGNIZE_ERRORS) expect(encodeToEditor({ type: 'recognize-result', requestId: 'r', error }).ok, error).toBe(true);
  });

  it('carries a request at the point cap within its frame limit and refuses one point or one stroke more', () => {
    // 200,000 points of full-precision-looking numbers over 17 strokes of 12,000 points and one of the rest.
    const column = (n: number, scale: number): number[] => Array.from({ length: n }, (_, i) => Math.round((1000.123456 + i * scale) * 100) / 100);
    const times = (n: number): number[] => Array.from({ length: n }, (_, i) => i * 8);
    const strokes: object[] = [];
    let left = BRIDGE_RECOGNIZE_MAX_TOTAL_POINTS;
    for (let i = 0; left > 0; i++) {
      const n = Math.min(12_000, left);
      strokes.push({ id: `stroke-${i}`, x: column(n, 0.37), y: column(n, 0.91), t: times(n), startTime: 1_700_000_000_000 + i });
      left -= n;
    }
    const full = encodeToNative(request({ strokes }) as ToNativeMessage);
    expect(full.ok).toBe(true);
    expect(full.ok && full.frame.length).toBeLessThanOrEqual(MAX_RECOGNIZE_FRAME_CHARS);
    expect(MAX_RECOGNIZE_FRAME_CHARS).toBeLessThan(MAX_STATE_FRAME_CHARS);
    const last = strokes[strokes.length - 1] as { x: number[]; y: number[]; t: number[] };
    const more = { ...last, x: [...last.x, 1], y: [...last.y, 1], t: [...last.t, last.t[last.t.length - 1]! + 1] };
    expect(parseToNative(frame(request({ strokes: [...strokes.slice(0, -1), more] })))).toMatchObject({ ok: false, reason: 'invalid-field' });
    const many = Array.from({ length: BRIDGE_RECOGNIZE_MAX_STROKES + 1 }, (_, i) => stroke(`m${i}`));
    expect(parseToNative(frame(request({ strokes: many })))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToNative(frame(request({ strokes: Array.from({ length: BRIDGE_RECOGNIZE_MAX_STROKES }, (_, i) => stroke(`m${i}`)) }))).ok).toBe(true);
  });

  it('refuses a result at its line limits and a frame padded past its limit', () => {
    const line = (n: number): { text: string } => ({ text: 'x'.repeat(n) });
    expect(parseToEditor(frame(result({ lines: Array.from({ length: 200 }, () => line(10)) }))).ok).toBe(true);
    expect(parseToEditor(frame(result({ lines: Array.from({ length: 201 }, () => line(1)) })))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame(result({ lines: [line(1001)] })))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame(result({ lines: Array.from({ length: 17 }, () => line(1000)) })))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToEditor(frame(result({ lines: [{ text: 'a', note: 'b' }] })))).toMatchObject({ ok: false });
    expect(parseToEditor(frame(result({ lines: [{ text: 'a' }], pad: 'y'.repeat(MAX_RECOGNIZE_RESULT_FRAME_CHARS) })))).toMatchObject({ ok: false, reason: 'frame-too-large' });
  });

  it('rejects malformed recognize-request frames field by field', () => {
    const bad: Array<[string, object]> = [
      ['no strokes', request({ strokes: [] })],
      ['strokes not an array', request({ strokes: 'abc' })],
      ['strokes null', request({ strokes: null })],
      ['stroke not an object', request({ strokes: [5] })],
      ['stroke null', request({ strokes: [null] })],
      ['stroke array', request({ strokes: [[1, 2]] })],
      ['stroke unknown field', request({ strokes: [stroke('s', { pressure: [1, 1, 1] })] })],
      ['stroke no id', request({ strokes: [stroke('s', { id: undefined })] })],
      ['stroke empty id', request({ strokes: [stroke('')] })],
      ['stroke long id', request({ strokes: [stroke('i'.repeat(65))] })],
      ['stroke id number', request({ strokes: [stroke('s', { id: 3 })] })],
      ['duplicate ids', request({ strokes: [stroke('s'), stroke('s')] })],
      ['no start time', request({ strokes: [stroke('s', { startTime: undefined })] })],
      ['start time negative', request({ strokes: [stroke('s', { startTime: -1 })] })],
      ['start time string', request({ strokes: [stroke('s', { startTime: '5' })] })],
      ['start time huge', request({ strokes: [stroke('s', { startTime: 1e16 })] })],
      ['x short', request({ strokes: [stroke('s', { x: [1, 2] })] })],
      ['y long', request({ strokes: [stroke('s', { y: [1, 2, 3, 4] })] })],
      ['t short', request({ strokes: [stroke('s', { t: [0, 1] })] })],
      ['empty columns', request({ strokes: [stroke('s', { x: [], y: [], t: [] })] })],
      ['x not an array', request({ strokes: [stroke('s', { x: '1,2,3' })] })],
      ['x null entry', request({ strokes: [stroke('s', { x: [1, null, 3] })] })],
      ['x string entry', request({ strokes: [stroke('s', { x: [1, '2', 3] })] })],
      ['x huge', request({ strokes: [stroke('s', { x: [1, 1e9, 3] })] })],
      ['t fraction', request({ strokes: [stroke('s', { t: [0, 1.5, 2] })] })],
      ['t decreasing', request({ strokes: [stroke('s', { t: [0, 8, 7] })] })],
      ['t negative', request({ strokes: [stroke('s', { t: [-1, 8, 9] })] })],
      ['t gap', request({ strokes: [stroke('s', { t: [0, 1, 2_000_000_000] })] })],
      ['stroke over 12,000 points', request({ strokes: [stroke('s', { x: Array(12_001).fill(1), y: Array(12_001).fill(1), t: Array(12_001).fill(0) })] })],
      ['no block', request({ blockId: undefined })],
      ['empty block', request({ blockId: '' })],
      ['block number', request({ blockId: 4 })],
      ['no request id', request({ requestId: undefined })],
      ['width zero', request({ width: 0 })],
      ['width negative', request({ width: -3 })],
      ['width string', request({ width: '600' })],
      ['width huge', request({ width: 1e7 })],
      ['height null', request({ height: null })],
      ['unknown field', request({ language: 'en' })],
      ['prototype key', request({ constructor: { a: 1 } })],
    ];
    for (const [name, message] of bad) expect(parseToNative(frame(message)), name).toMatchObject({ ok: false });
    for (const [name, message] of [['status request field', { type: 'recognizer-status-request', force: true }]] as Array<[string, object]>) expect(parseToNative(frame(message)), name).toMatchObject({ ok: false, reason: 'invalid-field' });
  });

  it('rejects malformed recognize-result and recognizer-status frames field by field', () => {
    const bad: Array<[string, object]> = [
      ['neither lines nor error', { type: 'recognize-result', requestId: 'r' }],
      ['both lines and error', result({ error: 'failed' })],
      ['error unknown', { type: 'recognize-result', requestId: 'r', error: 'because' }],
      ['error prototype key', { type: 'recognize-result', requestId: 'r', error: 'constructor' }],
      ['lines not an array', result({ lines: 'hello' })],
      ['line a string', result({ lines: ['hello'] })],
      ['line null', result({ lines: [null] })],
      ['line text number', result({ lines: [{ text: 5 }] })],
      ['line no text', result({ lines: [{}] })],
      ['no request id', result({ requestId: undefined })],
      ['request id empty', result({ requestId: '' })],
      ['unknown field', result({ confidence: 0.5 })],
      ['status state unknown', { type: 'recognizer-status', state: 'granted' }],
      ['status state prototype key', { type: 'recognizer-status', state: 'toString' }],
      ['status state missing', { type: 'recognizer-status' }],
      ['status bytes negative', { type: 'recognizer-status', state: 'ready', modelBytes: -1 }],
      ['status bytes fraction', { type: 'recognizer-status', state: 'ready', modelBytes: 1.5 }],
      ['status bytes null', { type: 'recognizer-status', state: 'ready', modelBytes: null }],
      ['status bytes string', { type: 'recognizer-status', state: 'ready', modelBytes: '20' }],
      ['status unknown field', { type: 'recognizer-status', state: 'ready', reason: 'declined' }],
    ];
    for (const [name, message] of bad) expect(parseToEditor(frame(message)), name).toMatchObject({ ok: false });
    for (const name of ['recognize-request', 'recognizer-status-request']) expect(parseToEditor(frame({ type: name })), name).toMatchObject({ ok: false, reason: 'unknown-type' });
    for (const name of ['recognize-result', 'recognizer-status']) expect(parseToNative(frame({ type: name })), name).toMatchObject({ ok: false, reason: 'unknown-type' });
  });

  it('fuzzes random corruptions of valid recognition frames: never throws, and any accepted frame passes validation again', () => {
    let seed = 0x7a11c0de;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const valid = [
      ...[request(), { type: 'recognizer-status-request' }].map(m => encodeToNative(m as ToNativeMessage)),
      ...[result(), result({ lines: undefined, error: 'timeout' }), { type: 'recognizer-status', state: 'ready', modelBytes: 5 }].map(m => encodeToEditor(m as ToEditorMessage)),
    ].flatMap(e => (e.ok ? [e.frame] : []));
    expect(valid).toHaveLength(5);
    let accepted = 0;
    for (let i = 0; i < 2000; i++) {
      const chars = valid[Math.floor(next() * valid.length)]!.split('');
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
        const out = parse(mutated);
        if (out.ok) {
          accepted++;
          expect(parse(JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, ...out.message })).ok).toBe(true);
        }
      }
    }
    expect(accepted).toBeLessThan(4000);
  });

  it('survives hostile JSON shapes without throwing', () => {
    const hostile = ['{"v":2,"type":"recognize-request","requestId":"r","blockId":"b","strokes":{"length":3},"width":1,"height":1}', '{"v":2,"type":"recognize-request","requestId":"r","blockId":"b","strokes":[{"id":"s","x":{"length":2},"y":[1],"t":[0],"startTime":0}],"width":1,"height":1}', '{"v":2,"type":"recognize-result","requestId":"r","lines":[{"text":{"a":1}}]}', '{"v":2,"type":["recognize-result"]}', '{"v":2,"type":"recognize-result","requestId":"r","lines":null,"error":null}'];
    for (const raw of hostile) {
      expect(() => parseToNative(raw)).not.toThrow();
      expect(() => parseToEditor(raw)).not.toThrow();
      expect(parseToNative(raw).ok, raw).toBe(false);
      expect(parseToEditor(raw).ok, raw).toBe(false);
    }
  });
});
