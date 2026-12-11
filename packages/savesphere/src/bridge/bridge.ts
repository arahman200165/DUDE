import { base64Length, base64ToBytes, bytesToBase64 } from './base64.js';
import { PASSAGE_FIELD_KINDS, type DerivedLink, type PassageFieldKind } from '../item.js';
import { SAVE_STATES, type SaveState } from '../save-state.js';

export { base64Length, base64ToBytes, bytesToBase64 } from './base64.js';

/**
 * Document ceilings the bridge enforces (PD-161). They repeat `BRIDGE_STATE_CEILING_BYTES` and `BRIDGE_UPDATE_CEILING_BYTES` of `@dude-devtools/savesphere-doc`
 * because this module is dependency-free (no Yjs, no `Buffer`: Hermes runs it on Android); the editor package's spec asserts they are equal.
 */
export const BRIDGE_STATE_CEILING_BYTES = 4 * 1024 * 1024;
export const BRIDGE_UPDATE_CEILING_BYTES = 256 * 1024;
/** Most updates one `remote-updates` frame may carry. */
export const BRIDGE_MAX_BATCH_UPDATES = 4096;

/** One searchable text block as the editor derives it (structurally the document package's `Passage`). */
export interface BridgePassage {
  blockId: string;
  fieldKind: PassageFieldKind;
  text: string;
}
/** A wikilink in a block (structurally the document package's `WikilinkRef`). */
export type BridgeLink = DerivedLink;
export interface BridgeDerived {
  passages: BridgePassage[];
  links: BridgeLink[];
}

/**
 * The Android WebView bridge protocol (PD-173): versioned JSON frames, one per `postMessage`, between the editor running
 * in the bundled WebView and native storage. Updates and states travel as base64 Yjs bytes; derived passages and links
 * travel beside them because the writer, not the reader, derives them (PD-158). The module is pure (no globals, no Yjs), so the
 * editor host in the WebView and the Android host controller in Hermes share this one definition (it moved here from `@dude-devtools/savesphere-editor` at
 * Milestone 881, which re-exports it).
 */
export const BRIDGE_PROTOCOL_VERSION = 2;
// Version 2 (Milestone 969, PD-222, PD-223) adds the ink messages and `update-required`, and is bumped together with the editor schema version
// (`EDITOR_SCHEMA_VERSION` of `@dude-devtools/savesphere-doc`): a page and an app that disagree on either refuse each other at `ready`.

/** Room for the derived passages and links that travel beside an update or snapshot. */
export const BRIDGE_DERIVED_ALLOWANCE_BYTES = 1024 * 1024;

/** A frame carrying one incremental update (base64 of the ceiling, plus derived data and the envelope). */
export const MAX_UPDATE_FRAME_CHARS = base64Length(BRIDGE_UPDATE_CEILING_BYTES) + BRIDGE_DERIVED_ALLOWANCE_BYTES;
/** A frame carrying a full state (init or snapshot). It is the largest frame, so it is the guard run before any parse. */
export const MAX_STATE_FRAME_CHARS = base64Length(BRIDGE_STATE_CEILING_BYTES) + BRIDGE_DERIVED_ALLOWANCE_BYTES;
/** Frames that carry no bytes (ready, ack, errors, attachment requests). */
export const MAX_CONTROL_FRAME_CHARS = 8 * 1024;

/**
 * The most bytes one committed stroke (`packStrokeData` of `@dude-devtools/savesphere-ink`: header plus codec blob) may carry over the bridge. A stroke has at most
 * 12,000 points at about 3 bytes each, so 128 KiB leaves room for the worst case of the codec.
 */
export const BRIDGE_INK_STROKE_MAX_BYTES = 128 * 1024;
/** A frame carrying one committed stroke. */
export const MAX_INK_FRAME_CHARS = base64Length(BRIDGE_INK_STROKE_MAX_BYTES) + 4 * 1024;

/** Ink tools of the tool-state message; the brush families mirror `BRUSH_FAMILIES` of the ink package (the bridge has no dependencies, the editor spec pins them equal). */
export const BRIDGE_INK_TOOLS = ['pen', 'highlighter', 'eraser', 'lasso'] as const;
export type BridgeInkTool = (typeof BRIDGE_INK_TOOLS)[number];
export const BRIDGE_INK_BRUSHES = ['pressure-pen', 'marker', 'highlighter'] as const;
export type BridgeInkBrush = (typeof BRIDGE_INK_BRUSHES)[number];
/** Why a stroke was dropped before or after it reached the document. */
export const BRIDGE_INK_CANCEL_REASONS = ['palm', 'gesture', 'limit', 'missing-block', 'invalid', 'read-only'] as const;
export type BridgeInkCancelReason = (typeof BRIDGE_INK_CANCEL_REASONS)[number];

/** The PD-164 vocabulary is `SAVE_STATES` of `save-state.ts`; the bridge carries it unchanged. */
export type BridgeSaveState = SaveState;

export const BRIDGE_ERROR_CODES = ['init-failed', 'apply-failed', 'update-too-large', 'doc-too-large', 'malformed-frame', 'unsupported-version'] as const;
export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];

export type ToEditorMessage =
  /** Open a note. `stateBase64` is the full Yjs state, or empty for a new note. */
  | { type: 'init'; itemId: string; readOnly: boolean; stateBase64: string }
  /** A remote update (sync) the editor applies without echoing it back. */
  | { type: 'remote-update'; updateBase64: string }
  /** An ordered batch of updates (the numbered log, then the unsent local ones) applied without echo: how native, which cannot merge Yjs bytes, hands over a document. */
  | { type: 'remote-updates'; updates: string[] }
  /** A full state (a Hub rebase snapshot beyond what this editor holds) merged without echo. */
  | { type: 'remote-state'; stateBase64: string }
  /** Native has durably stored every update up to and including `seq`. */
  | { type: 'ack'; seq: number }
  | { type: 'save-state'; state: BridgeSaveState }
  | { type: 'set-read-only'; readOnly: boolean }
  /** Native asks for the full state (before the app backgrounds); the editor answers with `snapshot`. */
  | { type: 'request-snapshot' }
  | { type: 'attachment-result'; requestId: string; ok: true; url: string }
  | { type: 'attachment-result'; requestId: string; ok: false; reason: string }
  /** The active ink tool (PD-222): the native tool palette owns it; the editor needs it for the eraser and lasso gestures and to know when a pen stroke belongs to native. `color` is `auto` or `#rrggbb[aa]`. */
  | { type: 'ink-tool'; active: boolean; tool: BridgeInkTool; brush: BridgeInkBrush; size: number; color: string }
  /** A finished stroke from the wet layer: `dataBase64` is `packStrokeData` (header and codec blob). The editor commits it to `ink:<blockId>`, renders it dry and answers `ink-ack`. */
  | { type: 'ink-stroke'; blockId: string; strokeId: string; dataBase64: string; color?: string }
  /** Native dropped a stroke it had started (palm, a scroll gesture took over): the editor discards anything it staged for it. */
  | { type: 'ink-cancel'; blockId: string; strokeId: string; reason: BridgeInkCancelReason };

export type ToNativeMessage =
  | { type: 'ready'; protocol: number }
  | { type: 'update'; seq: number; updateBase64: string; passages: BridgePassage[]; links: BridgeLink[] }
  | { type: 'snapshot'; stateBase64: string; passages: BridgePassage[]; links: BridgeLink[] }
  /** The passages and links the editor derived after it applied remote content (no edit happened, so no `update` carries them). */
  | { type: 'derived'; passages: BridgePassage[]; links: BridgeLink[] }
  | { type: 'request-attachment'; requestId: string; attachmentId: string }
  | { type: 'open-link'; targetItemId: string; targetBlockId?: string }
  | { type: 'error'; code: BridgeErrorCode; message: string }
  /** The rect of an ink container in WebView CSS pixels, reported on every scroll, zoom and layout change; `scale` is the device pixel ratio. `visible: false` means no container is under the pen. */
  | { type: 'ink-rect'; blockId: string; visible: boolean; x: number; y: number; width: number; height: number; scale: number }
  /** The stroke is committed and painted dry (two animation frames after the commit): native may remove its wet copy. */
  | { type: 'ink-ack'; blockId: string; strokeId: string }
  /** The editor refused a committed stroke (a limit, a deleted block, a read-only note): native removes the wet copy. */
  | { type: 'ink-cancel'; blockId: string; strokeId: string; reason: BridgeInkCancelReason }
  /** The document was written by a newer editor schema than this one reads (PD-223): the page opened it read-only and left it untouched. */
  | { type: 'update-required'; documentVersion: number; supportedVersion: number };

export type BridgeMessage = ToEditorMessage | ToNativeMessage;

export type BridgeFailureReason = 'frame-too-large' | 'malformed' | 'unsupported-version' | 'unknown-type' | 'invalid-field' | 'payload-too-large';

export type BridgeParse<T> = { ok: true; message: T } | { ok: false; reason: BridgeFailureReason; detail: string };
export type BridgeEncode = { ok: true; frame: string } | { ok: false; reason: BridgeFailureReason; detail: string };

const fail = (reason: BridgeFailureReason, detail: string): { ok: false; reason: BridgeFailureReason; detail: string } => ({ ok: false, reason, detail });

type Fields = Record<string, unknown>;
type Problem = string | { oversize: string };
type Check = (value: unknown) => Problem | null;

const isRecord = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value: unknown, max = 128): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decoded size of a base64 string without decoding it, or null when it is not canonical-length base64. */
function decodedBytes(text: string): number | null {
  if (text.length % 4 !== 0 || !BASE64.test(text)) return null;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  return (text.length / 4) * 3 - padding;
}

const bytesField = (limit: number, allowEmpty: boolean): Check => value => {
  if (typeof value !== 'string') return 'must be a base64 string';
  const size = decodedBytes(value);
  if (size === null) return 'is not valid base64';
  if (size === 0 && !allowEmpty) return 'must not be empty';
  return size > limit ? { oversize: `decodes to ${size} bytes, over the ${limit}-byte ceiling` } : null;
};

const stringField = (max: number, allowEmpty = false): Check => value =>
  typeof value === 'string' && value.length <= max && (allowEmpty || value.length > 0) ? null : `must be a string of at most ${max} characters`;
const idField: Check = value => (isId(value) ? null : 'must be a non-empty id');
const boolField: Check = value => (typeof value === 'boolean' ? null : 'must be a boolean');
const seqField: Check = value => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? null : 'must be a non-negative integer');
const enumField = (allowed: readonly string[]): Check => value => (typeof value === 'string' && allowed.includes(value) ? null : `must be one of ${allowed.join(', ')}`);
/** An ordered list of base64 updates: each at most `each` bytes and not empty, `maxCount` at most, `total` bytes at most together. */
const bytesList = (each: number, total: number, maxCount: number): Check => value => {
  if (!Array.isArray(value)) return 'must be an array of base64 strings';
  if (value.length === 0) return 'must not be empty';
  if (value.length > maxCount) return `holds more than ${maxCount} updates`;
  let sum = 0;
  for (const item of value) {
    if (typeof item !== 'string') return 'must be an array of base64 strings';
    const size = decodedBytes(item);
    if (size === null) return 'holds text that is not valid base64';
    if (size === 0) return 'holds an empty update';
    if (size > each) return { oversize: `holds an update of ${size} bytes, over the ${each}-byte ceiling` };
    sum += size;
  }
  return sum > total ? { oversize: `decodes to ${sum} bytes together, over the ${total}-byte ceiling` } : null;
};
const finiteField = (min: number, max: number): Check => value =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? null : `must be a number from ${min} to ${max}`;
const INK_COLOR = /^(auto|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8})$/;
const inkColorField: Check = value => (typeof value === 'string' && INK_COLOR.test(value) ? null : 'must be auto, #rrggbb or #rrggbbaa');
const optional = (check: Check): Check => value => (value === undefined ? null : check(value));

const PASSAGE_TEXT_MAX = BRIDGE_DERIVED_ALLOWANCE_BYTES;

function passagesCheck(value: unknown): string | null {
  if (!Array.isArray(value)) return 'must be an array';
  for (const passage of value) {
    if (!isRecord(passage) || !isId(passage.blockId) || typeof passage.text !== 'string' || passage.text.length > PASSAGE_TEXT_MAX) return 'holds an invalid passage';
    if (typeof passage.fieldKind !== 'string' || !(PASSAGE_FIELD_KINDS as readonly string[]).includes(passage.fieldKind)) return 'holds an unknown passage kind';
  }
  return null;
}

function linksCheck(value: unknown): string | null {
  if (!Array.isArray(value)) return 'must be an array';
  for (const link of value) {
    if (!isRecord(link) || !isId(link.blockId) || !isId(link.targetItemId)) return 'holds an invalid link';
    if (link.targetBlockId !== undefined && !isId(link.targetBlockId)) return 'holds an invalid link target block';
    if (link.label !== undefined && typeof link.label !== 'string') return 'holds an invalid link label';
  }
  return null;
}

interface Shape {
  fields: Record<string, Check>;
  /** Largest frame, in characters, this message type may occupy. */
  maxChars: number;
  /** Refuse a frame that carries a field the shape does not declare (the ink messages, new in protocol 2). */
  strict?: boolean;
}

const control = (fields: Record<string, Check>): Shape => ({ fields, maxChars: MAX_CONTROL_FRAME_CHARS });
const strictControl = (fields: Record<string, Check>): Shape => ({ fields, maxChars: MAX_CONTROL_FRAME_CHARS, strict: true });
const update = (fields: Record<string, Check>): Shape => ({ fields, maxChars: MAX_UPDATE_FRAME_CHARS });
const state = (fields: Record<string, Check>): Shape => ({ fields, maxChars: MAX_STATE_FRAME_CHARS });

const TO_EDITOR: Record<string, Shape> = {
  init: state({ itemId: idField, readOnly: boolField, stateBase64: bytesField(BRIDGE_STATE_CEILING_BYTES, true) }),
  'remote-update': update({ updateBase64: bytesField(BRIDGE_UPDATE_CEILING_BYTES, false) }),
  'remote-updates': state({ updates: bytesList(BRIDGE_UPDATE_CEILING_BYTES, BRIDGE_STATE_CEILING_BYTES, BRIDGE_MAX_BATCH_UPDATES) }),
  'remote-state': state({ stateBase64: bytesField(BRIDGE_STATE_CEILING_BYTES, false) }),
  ack: control({ seq: seqField }),
  'save-state': control({ state: enumField(SAVE_STATES) }),
  'set-read-only': control({ readOnly: boolField }),
  'request-snapshot': control({}),
  'attachment-result': control({ requestId: idField, ok: boolField, url: stringField(2048), reason: stringField(512) }),
  'ink-tool': strictControl({ active: boolField, tool: enumField(BRIDGE_INK_TOOLS), brush: enumField(BRIDGE_INK_BRUSHES), size: finiteField(0.1, 256), color: inkColorField }),
  'ink-stroke': {
    fields: { blockId: idField, strokeId: idField, dataBase64: bytesField(BRIDGE_INK_STROKE_MAX_BYTES, false), color: optional(inkColorField) },
    maxChars: MAX_INK_FRAME_CHARS,
    strict: true,
  },
  'ink-cancel': strictControl({ blockId: idField, strokeId: idField, reason: enumField(BRIDGE_INK_CANCEL_REASONS) }),
};

const TO_NATIVE: Record<string, Shape> = {
  ready: control({ protocol: seqField }),
  update: update({ seq: seqField, updateBase64: bytesField(BRIDGE_UPDATE_CEILING_BYTES, false), passages: passagesCheck, links: linksCheck }),
  snapshot: state({ stateBase64: bytesField(BRIDGE_STATE_CEILING_BYTES, false), passages: passagesCheck, links: linksCheck }),
  // Derived data of a whole document can exceed the allowance an update frame carries, so it gets the state-frame limit.
  derived: state({ passages: passagesCheck, links: linksCheck }),
  'request-attachment': control({ requestId: idField, attachmentId: idField }),
  'open-link': control({ targetItemId: idField, targetBlockId: optional(idField) }),
  error: control({ code: enumField(BRIDGE_ERROR_CODES), message: stringField(2048, true) }),
  'ink-rect': strictControl({ blockId: idField, visible: boolField, x: finiteField(-1e6, 1e6), y: finiteField(-1e6, 1e6), width: finiteField(0, 1e6), height: finiteField(0, 1e6), scale: finiteField(0.1, 16) }),
  'ink-ack': strictControl({ blockId: idField, strokeId: idField }),
  'ink-cancel': strictControl({ blockId: idField, strokeId: idField, reason: enumField(BRIDGE_INK_CANCEL_REASONS) }),
  'update-required': strictControl({ documentVersion: seqField, supportedVersion: seqField }),
};

function parseFrame<T>(raw: unknown, shapes: Record<string, Shape>): BridgeParse<T> {
  if (typeof raw !== 'string') return fail('malformed', 'a frame is a string');
  // Guard on the raw length before any parse: no frame, of any type, exceeds the full-state frame.
  if (raw.length > MAX_STATE_FRAME_CHARS) return fail('frame-too-large', `${raw.length} characters`);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return fail('malformed', 'not JSON');
  }
  if (!isRecord(json)) return fail('malformed', 'a frame is an object');
  if (json.v !== BRIDGE_PROTOCOL_VERSION) return fail('unsupported-version', `protocol ${String(json.v)}, this build speaks ${BRIDGE_PROTOCOL_VERSION}`);
  const type = json.type;
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(shapes, type)) return fail('unknown-type', String(type));
  const shape = shapes[type]!;
  if (raw.length > shape.maxChars) return fail('frame-too-large', `${type} frame of ${raw.length} characters, limit ${shape.maxChars}`);
  for (const [name, check] of Object.entries(shape.fields)) {
    // An attachment result carries `url` only when it succeeded and `reason` only when it failed.
    if (type === 'attachment-result' && ((name === 'url' && json.ok !== true) || (name === 'reason' && json.ok !== false))) continue;
    const problem = check(json[name]);
    if (problem === null) continue;
    return typeof problem === 'string' ? fail('invalid-field', `${type}.${name} ${problem}`) : fail('payload-too-large', `${type}.${name} ${problem.oversize}`);
  }
  if (shape.strict) {
    for (const key of Object.keys(json)) {
      if (key !== 'v' && key !== 'type' && !Object.prototype.hasOwnProperty.call(shape.fields, key)) return fail('invalid-field', `${type}.${key} is not a field of this message`);
    }
  }
  const { v: _version, ...message } = json;
  return { ok: true, message: message as unknown as T };
}

/** Parse a frame the editor received from native. Never throws. */
export const parseToEditor = (raw: unknown): BridgeParse<ToEditorMessage> => parseFrame<ToEditorMessage>(raw, TO_EDITOR);
/** Parse a frame native received from the editor. Never throws. */
export const parseToNative = (raw: unknown): BridgeParse<ToNativeMessage> => parseFrame<ToNativeMessage>(raw, TO_NATIVE);

function encodeFrame(message: BridgeMessage, shapes: Record<string, Shape>): BridgeEncode {
  const frame = JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, ...message });
  // Encoding validates by parsing back, so a sender can never emit a frame its peer would refuse.
  const parsed = parseFrame<BridgeMessage>(frame, shapes);
  return parsed.ok ? { ok: true, frame } : parsed;
}

export const encodeToEditor = (message: ToEditorMessage): BridgeEncode => encodeFrame(message, TO_EDITOR);
export const encodeToNative = (message: ToNativeMessage): BridgeEncode => encodeFrame(message, TO_NATIVE);

export function updateMessage(seq: number, update: Uint8Array, derived: BridgeDerived): ToNativeMessage {
  return { type: 'update', seq, updateBase64: bytesToBase64(update), passages: derived.passages, links: derived.links };
}

export function snapshotMessage(state: Uint8Array, derived: BridgeDerived): ToNativeMessage {
  return { type: 'snapshot', stateBase64: bytesToBase64(state), passages: derived.passages, links: derived.links };
}

/** The bytes of a validated message field. Call only on a message that came out of a parser. */
export const bytesOf = (base64: string): Uint8Array => base64ToBytes(base64);
