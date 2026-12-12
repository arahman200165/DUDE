import { base64Length } from './base64.js';
import {
  BRIDGE_INK_BRUSHES, BRIDGE_INK_MAX_POINTER_SAMPLES, BRIDGE_INK_MAX_POINTS, BRIDGE_INK_MAX_SAMPLE_GAP_MS, BRIDGE_INK_CANCEL_REASONS, BRIDGE_INK_POINTER_PHASES, BRIDGE_STATE_CEILING_BYTES,
  BRIDGE_UPDATE_CEILING_BYTES, BRIDGE_MAX_BATCH_UPDATES, MAX_INK_COLUMNS_FRAME_CHARS, MAX_INK_POINTER_FRAME_CHARS, MAX_STATE_FRAME_CHARS, MAX_UPDATE_FRAME_CHARS, MAX_CONTROL_FRAME_CHARS,
  type BridgeInkBrush, type BridgeInkCancelReason, type BridgeInkPointerPhase, type BridgeParse, type BridgeEncode, type BridgeFailureReason,
} from './bridge.js';

/**
 * The Android PDF viewer bridge (32-SS4, Milestone 979, PD-225, PD-226): versioned JSON frames, one per `postMessage`, between the PDF viewer running in the bundled `assets/savesphere-pdf` WebView
 * and native. It is a protocol of its own (the editor's is `bridge.ts`): a page and an app that disagree on `PDF_BRIDGE_PROTOCOL_VERSION` refuse each other at `ready`, and the set of message types
 * is closed. Like `bridge.ts` it is pure (no globals, no Yjs, no `Buffer`: Hermes runs it), and every frame is checked by a bounded validator before anything reads a field, in both directions.
 *
 * What does NOT travel here: the PDF bytes. The page reads them from ONE intercepted URL (`PDF_BLOB_URL`, served natively from a file in the app's private directory, with the byte range in the query
 * string), so the bridge carries only the length (`open`). The annotation layer is a Yjs document: its bytes travel as opaque base64 exactly like a note body's, and native never decodes one.
 */
export const PDF_BRIDGE_PROTOCOL_VERSION = 1;

/** The only origin the page may fetch from, and the one URL native serves from (the CSP's `connect-src`). `.invalid` never resolves, so a build that lost the interceptor fails closed. */
export const PDF_BLOB_ORIGIN = 'https://pdf-blob.invalid';
export const PDF_BLOB_URL = `${PDF_BLOB_ORIGIN}/doc.pdf`;

/** The longest file the viewer opens (the web reader's ceiling). */
export const PDF_BRIDGE_MAX_BYTES = 256 * 1024 * 1024;
export const PDF_BRIDGE_MAX_PAGES = 10_000;

/** The annotation tools, mirrored from `ANNOTATION_TOOLS` of `@dude-devtools/savesphere-pdf` (the bridge has no dependencies; the editor package's spec pins them equal). */
export const PDF_BRIDGE_TOOLS = ['select', 'highlight', 'underline', 'strikeout', 'note', 'textbox', 'pen', 'marker', 'eraser', 'lasso'] as const;
export type PdfBridgeTool = (typeof PDF_BRIDGE_TOOLS)[number];
/** Colour groups of `ColorGroup`. */
export const PDF_BRIDGE_COLOR_GROUPS = ['highlight', 'underline', 'strikeout', 'note', 'textbox'] as const;
export type PdfBridgeColorGroup = (typeof PDF_BRIDGE_COLOR_GROUPS)[number];
/** Annotation kinds of `ANNOTATION_KINDS`. */
export const PDF_BRIDGE_ANNOTATION_KINDS = ['highlight', 'underline', 'strikeout', 'comment', 'textbox', 'ink'] as const;
export type PdfBridgeAnnotationKind = (typeof PDF_BRIDGE_ANNOTATION_KINDS)[number];
export const PDF_BRIDGE_ZOOM_MODES = ['custom', 'fit-width', 'fit-page'] as const;
export type PdfBridgeZoomMode = (typeof PDF_BRIDGE_ZOOM_MODES)[number];
export const PDF_BRIDGE_ZOOM_ACTIONS = ['in', 'out', 'fit-width', 'fit-page', 'set'] as const;
export type PdfBridgeZoomAction = (typeof PDF_BRIDGE_ZOOM_ACTIONS)[number];
export const PDF_BRIDGE_FIND_ACTIONS = ['query', 'next', 'previous', 'clear'] as const;
export type PdfBridgeFindAction = (typeof PDF_BRIDGE_FIND_ACTIONS)[number];
export const PDF_BRIDGE_COMMANDS = ['undo', 'redo', 'delete-selection', 'escape'] as const;
export type PdfBridgeCommand = (typeof PDF_BRIDGE_COMMANDS)[number];

/** Why the page could not show the PDF or the layer. The sentences are native's (fixed, calm); the page never sends a library message. */
export const PDF_BRIDGE_ERRORS = ['password', 'invalid', 'missing', 'too-large', 'cancelled', 'unexpected', 'range-failed', 'bad-frame', 'bad-version'] as const;
export type PdfBridgeError = (typeof PDF_BRIDGE_ERRORS)[number];
export const PDF_BRIDGE_LAYER_ERRORS = ['init-failed', 'apply-failed', 'update-too-large', 'doc-too-large'] as const;
export type PdfBridgeLayerError = (typeof PDF_BRIDGE_LAYER_ERRORS)[number];

export const PDF_OUTLINE_MAX_ITEMS = 500;
export const PDF_OUTLINE_MAX_DEPTH = 8;
export const PDF_OUTLINE_TITLE_CHARS = 200;
export const PDF_MARKERS_MAX = 1000;
export const PDF_MARKER_LABEL_CHARS = 120;
export const PDF_URL_MAX_CHARS = 2048;
/** A frame carrying the outline or the markers (bounded lists of short strings, with JSON escapes). */
export const MAX_PDF_LIST_FRAME_CHARS = 256 * 1024;

export interface PdfBridgeOutlineItem {
  title: string;
  pageIndex: number;
  depth: number;
}
export interface PdfBridgeMarker {
  id: string;
  kind: PdfBridgeAnnotationKind;
  pageIndex: number;
  label: string;
}
export interface PdfBridgeToolState {
  tool: PdfBridgeTool;
  penSeen: boolean;
  fingerOrMouse: boolean;
  writable: boolean;
  canUndo: boolean;
  canRedo: boolean;
  /** The tools the owner may choose now (`select` is always one); the rest are refused with `notice`. */
  available: PdfBridgeTool[];
  notice: string | null;
}

export type ToPdfMessage =
  /** Open the document at `PDF_BLOB_URL`: `length` is the file's size (native knows it; the interceptor cannot report it), `page` the 0-based page to start on. */
  | { type: 'open'; length: number; page?: number }
  /** Open the annotation layer of these bytes. `stateBase64` is the Hub snapshot, or empty. `writable: false` keeps the tools off. Sent once per page load, after `ready`. */
  | { type: 'layer-init'; docId: string; writable: boolean; stateBase64: string }
  /** The numbered log then the unsent local updates (native cannot merge Yjs bytes), applied without echo. */
  | { type: 'layer-updates'; updates: string[] }
  | { type: 'layer-state'; stateBase64: string }
  | { type: 'layer-ack'; seq: number }
  | { type: 'layer-writable'; writable: boolean }
  /** Native wants the layer's full state before the screen closes; the page answers `layer-snapshot`. */
  | { type: 'layer-snapshot-request' }
  | { type: 'tool'; tool: PdfBridgeTool }
  | { type: 'color'; group: PdfBridgeColorGroup; color: string }
  /** The ink style of the pen, marker and the others: the brush family, the width in ink units (1/96 inch) and `auto` or `#rrggbb[aa]`. */
  | { type: 'ink-style'; brush: BridgeInkBrush; size: number; color: string }
  | { type: 'finger-or-mouse'; on: boolean }
  | { type: 'command'; command: PdfBridgeCommand }
  | { type: 'go-to-page'; pageIndex: number }
  | { type: 'zoom'; action: PdfBridgeZoomAction; factor?: number }
  | { type: 'rotate'; degrees: number }
  | { type: 'find'; action: PdfBridgeFindAction; query?: string }
  /** The theme: `#rrggbb` colours for the area around the paper and the viewer's focus and find highlights. The paper itself stays white. */
  | { type: 'theme'; background: string; foreground: string; focus: string; match: string; matchCurrent: string }
  | { type: 'ink-stroke-columns'; pageIndex: number; strokeId: string; tool: 'pen' | 'highlighter'; brush: BridgeInkBrush; size: number; color?: string; startTime: number; count: number; truncated?: boolean; x: number[]; y: number[]; t: number[]; pressure: number[]; tilt: number[]; orientation: number[] }
  | { type: 'ink-pointer'; pageIndex: number; phase: BridgeInkPointerPhase; x: number[]; y: number[] }
  | { type: 'ink-cancel'; pageIndex: number; strokeId: string; reason: BridgeInkCancelReason };

export type ToHostMessage =
  | { type: 'ready'; protocol: number }
  | { type: 'document'; numPages: number }
  | { type: 'page'; pageIndex: number; numPages: number }
  | { type: 'zoom'; mode: PdfBridgeZoomMode; factor: number }
  | { type: 'rotation'; rotation: number }
  | { type: 'find'; query: string; count: number; current: number; searching: boolean; truncated: boolean }
  | { type: 'error'; code: PdfBridgeError }
  | { type: 'outline'; items: PdfBridgeOutlineItem[] }
  | { type: 'markers'; markers: PdfBridgeMarker[] }
  | { type: 'tool-state'; state: PdfBridgeToolState }
  | { type: 'pen-detected' }
  /** The reader tapped a web link: the host decides what opening means (it shows the address and opens it only on a second, explicit tap). `url` is `http:` or `https:` only. */
  | { type: 'link-click'; url: string }
  | { type: 'layer-update'; seq: number; updateBase64: string }
  | { type: 'layer-snapshot'; stateBase64: string }
  | { type: 'layer-error'; code: PdfBridgeLayerError }
  /** The page's rect in WebView CSS pixels (clipped to the visible area), reported on every scroll, zoom and layout change. `scale` is the device pixel ratio, `zoom` the page's CSS pixels per ink unit. `visible: false` means no page is under the pen. */
  | { type: 'ink-rect'; pageIndex: number; visible: boolean; x: number; y: number; width: number; height: number; scale: number; zoom: number }
  | { type: 'ink-ack'; pageIndex: number; strokeId: string }
  | { type: 'ink-cancel'; pageIndex: number; strokeId: string; reason: BridgeInkCancelReason };

export type PdfBridgeMessage = ToPdfMessage | ToHostMessage;

const fail = (reason: BridgeFailureReason, detail: string): { ok: false; reason: BridgeFailureReason; detail: string } => ({ ok: false, reason, detail });

type Fields = Record<string, unknown>;
type Problem = string | { oversize: string };
type Check = (value: unknown) => Problem | null;

const isRecord = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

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
const boolField: Check = value => (typeof value === 'boolean' ? null : 'must be a boolean');
const enumField = (allowed: readonly string[]): Check => value => (typeof value === 'string' && allowed.includes(value) ? null : `must be one of ${allowed.join(', ')}`);
const wholeField = (min: number, max: number): Check => value =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? null : `must be a whole number from ${min} to ${max}`;
const finiteField = (min: number, max: number): Check => value =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? null : `must be a number from ${min} to ${max}`;
const stringField = (max: number, allowEmpty = false): Check => value =>
  typeof value === 'string' && value.length <= max && (allowEmpty || value.length > 0) ? null : `must be a string of at most ${max} characters`;
const optional = (check: Check): Check => value => (value === undefined ? null : check(value));
const idOf = (max: number): Check => value => (typeof value === 'string' && value.length > 0 && value.length <= max ? null : `must be a non-empty id of at most ${max} characters`);
const HEX6 = /^#[0-9a-fA-F]{6}$/;
const hexField: Check = value => (typeof value === 'string' && HEX6.test(value) ? null : 'must be #rrggbb');
const INK_COLOR = /^(auto|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8})$/;
const inkColorField: Check = value => (typeof value === 'string' && INK_COLOR.test(value) ? null : 'must be auto, #rrggbb or #rrggbbaa');
const DOC_ID = /^pdf-annotations:[A-Za-z0-9_-]{1,64}:[0-9a-f]{64}$/;
const docIdField: Check = value => (typeof value === 'string' && DOC_ID.test(value) ? null : 'must be a pdf-annotations document id');
const pageField: Check = wholeField(0, PDF_BRIDGE_MAX_PAGES - 1);
const strokeIdField: Check = idOf(128);
const seqField: Check = wholeField(0, Number.MAX_SAFE_INTEGER);
/** Only `http:` and `https:` addresses with a host and no embedded credentials, within a bounded length: the one kind of address a link click may carry. */
const urlField: Check = value => {
  if (typeof value !== 'string' || value.length === 0 || value.length > PDF_URL_MAX_CHARS) return `must be a web address of at most ${PDF_URL_MAX_CHARS} characters`;
  if (!/^https?:\/\/[^\s/?#@]+([/?#]\S*)?$/i.test(value)) return 'must be an http or https address without credentials';
  return null;
};

const SAMPLE_LIMIT = 1e6;
const columnField = (min: number, max: number, mode: 'real' | 'time' = 'real'): Check => value => {
  if (!Array.isArray(value)) return 'must be an array of numbers';
  if (value.length > BRIDGE_INK_MAX_POINTS) return `holds more than ${BRIDGE_INK_MAX_POINTS} values`;
  let previous = 0;
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item < min || item > max) return `must hold numbers from ${min} to ${max}`;
    if (mode === 'time') {
      if (!Number.isInteger(item) || item < previous) return 'must hold whole milliseconds that never decrease';
      if (item - previous > BRIDGE_INK_MAX_SAMPLE_GAP_MS) return `must not have a gap over ${BRIDGE_INK_MAX_SAMPLE_GAP_MS} ms between samples`;
      previous = item;
    }
  }
  return null;
};
const pointerColumn: Check = value => {
  if (!Array.isArray(value)) return 'must be an array of numbers';
  if (value.length > BRIDGE_INK_MAX_POINTER_SAMPLES) return `holds more than ${BRIDGE_INK_MAX_POINTER_SAMPLES} values`;
  return value.every(item => typeof item === 'number' && Number.isFinite(item) && Math.abs(item) <= SAMPLE_LIMIT) ? null : `must hold numbers within +-${SAMPLE_LIMIT}`;
};
const countField: Check = wholeField(1, BRIDGE_INK_MAX_POINTS);

const outlineField: Check = value => {
  if (!Array.isArray(value)) return 'must be an array';
  if (value.length > PDF_OUTLINE_MAX_ITEMS) return `holds more than ${PDF_OUTLINE_MAX_ITEMS} items`;
  for (const item of value) {
    if (!isRecord(item) || Object.keys(item).some(key => key !== 'title' && key !== 'pageIndex' && key !== 'depth')) return 'holds an item that is not { title, pageIndex, depth }';
    if (typeof item.title !== 'string' || item.title.length > PDF_OUTLINE_TITLE_CHARS) return `holds a title over ${PDF_OUTLINE_TITLE_CHARS} characters`;
    if (pageField(item.pageIndex) !== null) return 'holds an item with a bad page';
    if (wholeField(0, PDF_OUTLINE_MAX_DEPTH)(item.depth) !== null) return `holds an item deeper than ${PDF_OUTLINE_MAX_DEPTH}`;
  }
  return null;
};
const markersField: Check = value => {
  if (!Array.isArray(value)) return 'must be an array';
  if (value.length > PDF_MARKERS_MAX) return `holds more than ${PDF_MARKERS_MAX} markers`;
  for (const marker of value) {
    if (!isRecord(marker) || Object.keys(marker).some(key => key !== 'id' && key !== 'kind' && key !== 'pageIndex' && key !== 'label')) return 'holds a marker that is not { id, kind, pageIndex, label }';
    if (idOf(64)(marker.id) !== null) return 'holds a marker with a bad id';
    if (enumField(PDF_BRIDGE_ANNOTATION_KINDS)(marker.kind) !== null) return 'holds a marker with an unknown kind';
    if (pageField(marker.pageIndex) !== null) return 'holds a marker with a bad page';
    if (typeof marker.label !== 'string' || marker.label.length > PDF_MARKER_LABEL_CHARS) return `holds a label over ${PDF_MARKER_LABEL_CHARS} characters`;
  }
  return null;
};
const TOOL_STATE_KEYS = ['tool', 'penSeen', 'fingerOrMouse', 'writable', 'canUndo', 'canRedo', 'available', 'notice'];
const toolStateField: Check = value => {
  if (!isRecord(value) || Object.keys(value).some(key => !TOOL_STATE_KEYS.includes(key))) return 'must be a tool state object';
  for (const key of TOOL_STATE_KEYS) if (!(key in value)) return `lacks ${key}`;
  if (enumField(PDF_BRIDGE_TOOLS)(value.tool) !== null) return 'holds an unknown tool';
  for (const key of ['penSeen', 'fingerOrMouse', 'writable', 'canUndo', 'canRedo']) if (boolField(value[key]) !== null) return `${key} must be a boolean`;
  if (!Array.isArray(value.available) || value.available.length > PDF_BRIDGE_TOOLS.length || value.available.some(tool => enumField(PDF_BRIDGE_TOOLS)(tool) !== null)) return 'holds a bad list of tools';
  if (value.notice !== null && (typeof value.notice !== 'string' || value.notice.length > 300)) return 'holds a bad notice';
  return null;
};

interface Shape {
  fields: Record<string, Check>;
  maxChars: number;
  relate?: (json: Fields) => string | null;
}

const strict = (fields: Record<string, Check>, maxChars = MAX_CONTROL_FRAME_CHARS, relate?: (json: Fields) => string | null): Shape => ({ fields, maxChars, ...(relate === undefined ? {} : { relate }) });

const INK_COLUMN_NAMES = ['x', 'y', 't', 'pressure', 'tilt', 'orientation'] as const;

const TO_PDF: Record<string, Shape> = {
  open: strict({ length: wholeField(1, PDF_BRIDGE_MAX_BYTES), page: optional(pageField) }),
  'layer-init': strict({ docId: docIdField, writable: boolField, stateBase64: bytesField(BRIDGE_STATE_CEILING_BYTES, true) }, MAX_STATE_FRAME_CHARS),
  'layer-updates': strict({ updates: bytesList(BRIDGE_UPDATE_CEILING_BYTES, BRIDGE_STATE_CEILING_BYTES, BRIDGE_MAX_BATCH_UPDATES) }, MAX_STATE_FRAME_CHARS),
  'layer-state': strict({ stateBase64: bytesField(BRIDGE_STATE_CEILING_BYTES, false) }, MAX_STATE_FRAME_CHARS),
  'layer-ack': strict({ seq: seqField }),
  'layer-writable': strict({ writable: boolField }),
  'layer-snapshot-request': strict({}),
  tool: strict({ tool: enumField(PDF_BRIDGE_TOOLS) }),
  color: strict({ group: enumField(PDF_BRIDGE_COLOR_GROUPS), color: hexField }),
  'ink-style': strict({ brush: enumField(BRIDGE_INK_BRUSHES), size: finiteField(0.1, 256), color: inkColorField }),
  'finger-or-mouse': strict({ on: boolField }),
  command: strict({ command: enumField(PDF_BRIDGE_COMMANDS) }),
  'go-to-page': strict({ pageIndex: pageField }),
  zoom: strict({ action: enumField(PDF_BRIDGE_ZOOM_ACTIONS), factor: optional(finiteField(0.1, 8)) }, MAX_CONTROL_FRAME_CHARS, json => ((json.action === 'set') === (json.factor !== undefined) ? null : '`factor` is required for set and for nothing else')),
  rotate: strict({ degrees: wholeField(-360, 360) }),
  find: strict({ action: enumField(PDF_BRIDGE_FIND_ACTIONS), query: optional(stringField(200, true)) }, MAX_CONTROL_FRAME_CHARS, json => ((json.action === 'query') === (json.query !== undefined) ? null : '`query` is required for query and for nothing else')),
  theme: strict({ background: hexField, foreground: hexField, focus: hexField, match: hexField, matchCurrent: hexField }),
  'ink-stroke-columns': strict(
    {
      pageIndex: pageField,
      strokeId: strokeIdField,
      tool: enumField(['pen', 'highlighter']),
      brush: enumField(BRIDGE_INK_BRUSHES),
      size: finiteField(0.1, 256),
      color: optional(inkColorField),
      startTime: finiteField(0, 1e15),
      count: countField,
      truncated: optional(boolField),
      x: columnField(-SAMPLE_LIMIT, SAMPLE_LIMIT),
      y: columnField(-SAMPLE_LIMIT, SAMPLE_LIMIT),
      t: columnField(0, 2 ** 31 - 1, 'time'),
      pressure: columnField(0, 1),
      tilt: columnField(0, 1.5709),
      orientation: columnField(0, 6.2833),
    },
    MAX_INK_COLUMNS_FRAME_CHARS,
    json => (INK_COLUMN_NAMES.every(name => (json[name] as unknown[]).length === json.count) ? null : 'every column must hold exactly `count` values'),
  ),
  'ink-pointer': strict({ pageIndex: pageField, phase: enumField(BRIDGE_INK_POINTER_PHASES), x: pointerColumn, y: pointerColumn }, MAX_INK_POINTER_FRAME_CHARS, json =>
    ((json.x as unknown[]).length === (json.y as unknown[]).length ? null : 'x and y must hold the same number of values')),
  'ink-cancel': strict({ pageIndex: pageField, strokeId: strokeIdField, reason: enumField(BRIDGE_INK_CANCEL_REASONS) }),
};

const TO_HOST: Record<string, Shape> = {
  ready: strict({ protocol: wholeField(0, 1000) }),
  document: strict({ numPages: wholeField(0, PDF_BRIDGE_MAX_PAGES) }),
  page: strict({ pageIndex: pageField, numPages: wholeField(1, PDF_BRIDGE_MAX_PAGES) }),
  zoom: strict({ mode: enumField(PDF_BRIDGE_ZOOM_MODES), factor: finiteField(0.01, 20) }),
  rotation: strict({ rotation: wholeField(0, 270) }, MAX_CONTROL_FRAME_CHARS, json => ((json.rotation as number) % 90 === 0 ? null : 'must be a multiple of 90')),
  find: strict({ query: stringField(200, true), count: wholeField(0, 1_000_000), current: wholeField(0, 1_000_000), searching: boolField, truncated: boolField }),
  error: strict({ code: enumField(PDF_BRIDGE_ERRORS) }),
  outline: strict({ items: outlineField }, MAX_PDF_LIST_FRAME_CHARS),
  markers: strict({ markers: markersField }, MAX_PDF_LIST_FRAME_CHARS),
  'tool-state': strict({ state: toolStateField }),
  'pen-detected': strict({}),
  'link-click': strict({ url: urlField }),
  'layer-update': strict({ seq: seqField, updateBase64: bytesField(BRIDGE_UPDATE_CEILING_BYTES, false) }, MAX_UPDATE_FRAME_CHARS),
  'layer-snapshot': strict({ stateBase64: bytesField(BRIDGE_STATE_CEILING_BYTES, false) }, MAX_STATE_FRAME_CHARS),
  'layer-error': strict({ code: enumField(PDF_BRIDGE_LAYER_ERRORS) }),
  'ink-rect': strict({
    pageIndex: pageField, visible: boolField, x: finiteField(-1e6, 1e6), y: finiteField(-1e6, 1e6), width: finiteField(0, 1e6), height: finiteField(0, 1e6), scale: finiteField(0.1, 16), zoom: finiteField(0.01, 100),
  }),
  'ink-ack': strict({ pageIndex: pageField, strokeId: strokeIdField }),
  'ink-cancel': strict({ pageIndex: pageField, strokeId: strokeIdField, reason: enumField(BRIDGE_INK_CANCEL_REASONS) }),
};

function parseFrame<T>(raw: unknown, shapes: Record<string, Shape>): BridgeParse<T> {
  if (typeof raw !== 'string') return fail('malformed', 'a frame is a string');
  // No frame, of any type, exceeds the full-state frame: the guard runs before any parse.
  if (raw.length > MAX_STATE_FRAME_CHARS) return fail('frame-too-large', `${raw.length} characters`);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return fail('malformed', 'not JSON');
  }
  if (!isRecord(json)) return fail('malformed', 'a frame is an object');
  if (json.v !== PDF_BRIDGE_PROTOCOL_VERSION) return fail('unsupported-version', `protocol ${String(json.v)}, this build speaks ${PDF_BRIDGE_PROTOCOL_VERSION}`);
  const type = json.type;
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(shapes, type)) return fail('unknown-type', String(type));
  const shape = shapes[type]!;
  if (raw.length > shape.maxChars) return fail('frame-too-large', `${type} frame of ${raw.length} characters, limit ${shape.maxChars}`);
  for (const [name, check] of Object.entries(shape.fields)) {
    const problem = check(json[name]);
    if (problem === null) continue;
    return typeof problem === 'string' ? fail('invalid-field', `${type}.${name} ${problem}`) : fail('payload-too-large', `${type}.${name} ${problem.oversize}`);
  }
  // Every message is strict: a field the shape does not declare is refused.
  for (const key of Object.keys(json)) {
    if (key !== 'v' && key !== 'type' && !Object.prototype.hasOwnProperty.call(shape.fields, key)) return fail('invalid-field', `${type}.${key} is not a field of this message`);
  }
  const related = shape.relate?.(json);
  if (related) return fail('invalid-field', `${type} ${related}`);
  const { v: _version, ...message } = json;
  return { ok: true, message: message as unknown as T };
}

/** Parse a frame the PDF page received from native. Never throws. */
export const parseToPdf = (raw: unknown): BridgeParse<ToPdfMessage> => parseFrame<ToPdfMessage>(raw, TO_PDF);
/** Parse a frame native received from the PDF page. Never throws. */
export const parseToHost = (raw: unknown): BridgeParse<ToHostMessage> => parseFrame<ToHostMessage>(raw, TO_HOST);

function encodeFrame(message: PdfBridgeMessage, shapes: Record<string, Shape>): BridgeEncode {
  const frame = JSON.stringify({ v: PDF_BRIDGE_PROTOCOL_VERSION, ...message });
  // Encoding validates by parsing back, so a sender can never emit a frame its peer would refuse.
  const parsed = parseFrame<PdfBridgeMessage>(frame, shapes);
  return parsed.ok ? { ok: true, frame } : parsed;
}

export const encodeToPdf = (message: ToPdfMessage): BridgeEncode => encodeFrame(message, TO_PDF);
export const encodeToHost = (message: ToHostMessage): BridgeEncode => encodeFrame(message, TO_HOST);

/** A frame size that cannot be exceeded by a valid layer update (the base64 of the ceiling, plus the envelope). */
export const MAX_PDF_LAYER_UPDATE_BASE64 = base64Length(BRIDGE_UPDATE_CEILING_BYTES);
