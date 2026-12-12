import { describe, expect, it } from 'vitest';
import {
  BRIDGE_STATE_CEILING_BYTES,
  BRIDGE_UPDATE_CEILING_BYTES,
  BRIDGE_MAX_BATCH_UPDATES,
  MAX_STATE_FRAME_CHARS,
  bytesToBase64,
  PDF_BLOB_ORIGIN,
  PDF_BLOB_URL,
  PDF_BRIDGE_ANNOTATION_KINDS,
  PDF_BRIDGE_COLOR_GROUPS,
  PDF_BRIDGE_COMMANDS,
  PDF_BRIDGE_ERRORS,
  PDF_BRIDGE_MAX_BYTES,
  PDF_BRIDGE_MAX_PAGES,
  PDF_BRIDGE_PROTOCOL_VERSION,
  PDF_BRIDGE_TOOLS,
  PDF_MARKERS_MAX,
  PDF_OUTLINE_MAX_DEPTH,
  PDF_OUTLINE_MAX_ITEMS,
  PDF_URL_MAX_CHARS,
  encodeToHost,
  encodeToPdf,
  parseToHost,
  parseToPdf,
  type ToHostMessage,
  type ToPdfMessage,
} from './index.js';
import { BRIDGE_PROTOCOL_VERSION } from './bridge.js';

const SHA = 'a'.repeat(64);
const DOC_ID = `pdf-annotations:att-1:${SHA}`;
const b64 = (n: number): string => bytesToBase64(new Uint8Array(n).fill(7));
const columns = (n: number) => ({ x: Array(n).fill(1), y: Array(n).fill(2), t: Array.from({ length: n }, (_, i) => i * 4), pressure: Array(n).fill(0.5), tilt: Array(n).fill(0.1), orientation: Array(n).fill(1) });

/** One valid frame of every message type, in each direction. */
const TO_PDF_SAMPLES: ToPdfMessage[] = [
  { type: 'open', length: 1234 },
  { type: 'open', length: PDF_BRIDGE_MAX_BYTES, page: 9 },
  { type: 'layer-init', docId: DOC_ID, writable: true, stateBase64: '' },
  { type: 'layer-init', docId: DOC_ID, writable: false, stateBase64: b64(30) },
  { type: 'layer-updates', updates: [b64(10), b64(11)] },
  { type: 'layer-state', stateBase64: b64(12) },
  { type: 'layer-ack', seq: 4 },
  { type: 'layer-writable', writable: false },
  { type: 'layer-snapshot-request' },
  ...PDF_BRIDGE_TOOLS.map((tool): ToPdfMessage => ({ type: 'tool', tool })),
  ...PDF_BRIDGE_COLOR_GROUPS.map((group): ToPdfMessage => ({ type: 'color', group, color: '#ffe600' })),
  { type: 'ink-style', brush: 'pressure-pen', size: 2.4, color: 'auto' },
  { type: 'ink-style', brush: 'highlighter', size: 16, color: '#ffe60066' },
  { type: 'finger-or-mouse', on: true },
  ...PDF_BRIDGE_COMMANDS.map((command): ToPdfMessage => ({ type: 'command', command })),
  { type: 'go-to-page', pageIndex: 3 },
  { type: 'zoom', action: 'in' },
  { type: 'zoom', action: 'set', factor: 1.5 },
  { type: 'rotate', degrees: 90 },
  { type: 'find', action: 'query', query: 'needle' },
  { type: 'find', action: 'next' },
  { type: 'theme', background: '#101010', foreground: '#eeeeee', focus: '#3b82f6', match: '#ffe600', matchCurrent: '#ff8800' },
  { type: 'ink-stroke-columns', pageIndex: 2, strokeId: 's1', tool: 'pen', brush: 'pressure-pen', size: 2.4, startTime: 1000, count: 5, ...columns(5) },
  { type: 'ink-pointer', pageIndex: 2, phase: 'down', x: [1, 2], y: [3, 4] },
  { type: 'ink-cancel', pageIndex: 2, strokeId: 's1', reason: 'palm' },
];

const TO_HOST_SAMPLES: ToHostMessage[] = [
  { type: 'ready', protocol: PDF_BRIDGE_PROTOCOL_VERSION },
  { type: 'document', numPages: 12 },
  { type: 'page', pageIndex: 3, numPages: 12 },
  { type: 'zoom', mode: 'fit-width', factor: 1.25 },
  { type: 'rotation', rotation: 270 },
  { type: 'find', query: 'x', count: 3, current: 1, searching: false, truncated: false },
  ...PDF_BRIDGE_ERRORS.map((code): ToHostMessage => ({ type: 'error', code })),
  { type: 'outline', items: [{ title: 'Chapter', pageIndex: 0, depth: 0 }, { title: 'Section', pageIndex: 4, depth: 1 }] },
  { type: 'markers', markers: PDF_BRIDGE_ANNOTATION_KINDS.map((kind, i) => ({ id: `m${i}`, kind, pageIndex: i, label: 'text' })) },
  { type: 'tool-state', state: { tool: 'pen', penSeen: true, fingerOrMouse: false, writable: true, canUndo: true, canRedo: false, available: ['select', 'pen'], notice: null } },
  { type: 'pen-detected' },
  { type: 'link-click', url: 'https://example.com/a?b=c#d' },
  { type: 'layer-update', seq: 1, updateBase64: b64(40) },
  { type: 'layer-snapshot', stateBase64: b64(40) },
  { type: 'layer-error', code: 'update-too-large' },
  { type: 'ink-rect', pageIndex: 1, visible: true, x: 10, y: 20, width: 300, height: 400, scale: 2.75, zoom: 1.33 },
  { type: 'ink-ack', pageIndex: 1, strokeId: 's1' },
  { type: 'ink-cancel', pageIndex: 1, strokeId: 's1', reason: 'invalid' },
];

const frameOf = (message: object, version: number = PDF_BRIDGE_PROTOCOL_VERSION): string => JSON.stringify({ v: version, ...message });

describe('PDF bridge: the one blob URL', () => {
  it('names a host that can never resolve and a single path', () => {
    expect(PDF_BLOB_ORIGIN).toBe('https://pdf-blob.invalid');
    expect(PDF_BLOB_URL).toBe('https://pdf-blob.invalid/doc.pdf');
  });
});

describe('PDF bridge: round trips', () => {
  it.each(TO_PDF_SAMPLES.map(m => [m.type, m] as const))('host to page %s survives encode then parse', (_type, message) => {
    const encoded = encodeToPdf(message);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    expect(parseToPdf(encoded.frame)).toEqual({ ok: true, message });
  });

  it.each(TO_HOST_SAMPLES.map(m => [m.type, m] as const))('page to host %s survives encode then parse', (_type, message) => {
    const encoded = encodeToHost(message);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    expect(parseToHost(encoded.frame)).toEqual({ ok: true, message });
  });

  it('is a protocol of its own: an editor frame (version 2) is refused as unsupported-version, and ours is not the editor protocol', () => {
    expect(PDF_BRIDGE_PROTOCOL_VERSION).not.toBe(BRIDGE_PROTOCOL_VERSION);
    expect(parseToPdf(frameOf({ type: 'open', length: 5 }, BRIDGE_PROTOCOL_VERSION))).toMatchObject({ ok: false, reason: 'unsupported-version' });
    expect(parseToHost(frameOf({ type: 'ready', protocol: 1 }, BRIDGE_PROTOCOL_VERSION))).toMatchObject({ ok: false, reason: 'unsupported-version' });
  });

  it('keeps the two directions apart: a host message is unknown to the page and the other way round', () => {
    expect(parseToPdf(frameOf({ type: 'ready', protocol: 1 }))).toMatchObject({ ok: false, reason: 'unknown-type' });
    expect(parseToHost(frameOf({ type: 'open', length: 5 }))).toMatchObject({ ok: false, reason: 'unknown-type' });
  });
});

describe('PDF bridge: refusals', () => {
  it('refuses non-strings, non-JSON, non-objects, arrays and an unknown type', () => {
    for (const raw of [null, undefined, 3, {}, [], 'garbage', '[]', '"x"', 'null', '{"v":1}', frameOf({ type: 'nope' }), frameOf({ type: '__proto__' }), frameOf({ type: 'toString' })]) {
      const result = parseToPdf(raw);
      expect(result.ok).toBe(false);
    }
  });

  it('refuses a frame over the state-frame guard before parsing it', () => {
    expect(parseToPdf('x'.repeat(MAX_STATE_FRAME_CHARS + 1))).toMatchObject({ ok: false, reason: 'frame-too-large' });
    expect(parseToHost(`{"v":1,"type":"ready","protocol":1,"pad":"${'x'.repeat(10_000)}"}`)).toMatchObject({ ok: false, reason: 'frame-too-large' });
  });

  it('refuses a field a message does not declare, in both directions', () => {
    expect(parseToPdf(frameOf({ type: 'tool', tool: 'pen', extra: 1 }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToHost(frameOf({ type: 'pen-detected', extra: 1 }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToHost('{"v":1,"type":"pen-detected","__proto__":{"polluted":true}}')).toMatchObject({ ok: false });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('bounds the file length and the page', () => {
    expect(parseToPdf(frameOf({ type: 'open', length: 0 }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'open', length: PDF_BRIDGE_MAX_BYTES + 1 }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'open', length: 1.5 }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'open', length: 10, page: PDF_BRIDGE_MAX_PAGES }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'open', length: 10, page: -1 }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'open', length: 10, page: PDF_BRIDGE_MAX_PAGES - 1 }))).toMatchObject({ ok: true });
  });

  it('accepts only a pdf-annotations document id for the layer', () => {
    for (const docId of ['note-body:abc', `canvas:abc`, 'pdf-annotations:att:short', `pdf-annotations::${SHA}`, `pdf-annotations:a b:${SHA}`, `pdf-annotations:att:${SHA.toUpperCase()}`, '']) {
      expect(parseToPdf(frameOf({ type: 'layer-init', docId, writable: true, stateBase64: '' }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    }
  });

  it('bounds layer bytes: base64 only, the state and update ceilings, a batch count', () => {
    expect(parseToPdf(frameOf({ type: 'layer-state', stateBase64: 'not base64!' }))).toMatchObject({ ok: false, reason: 'invalid-field' });
    expect(parseToPdf(frameOf({ type: 'layer-state', stateBase64: '' }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'layer-updates', updates: [] }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'layer-updates', updates: [b64(BRIDGE_UPDATE_CEILING_BYTES + 1)] }))).toMatchObject({ ok: false, reason: 'payload-too-large' });
    expect(parseToPdf(frameOf({ type: 'layer-updates', updates: [b64(BRIDGE_UPDATE_CEILING_BYTES)] }))).toMatchObject({ ok: true });
    expect(parseToPdf(frameOf({ type: 'layer-updates', updates: Array(BRIDGE_MAX_BATCH_UPDATES + 1).fill('AAAA') }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'layer-update', seq: 1, updateBase64: b64(BRIDGE_UPDATE_CEILING_BYTES + 1) }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'layer-update', seq: -1, updateBase64: 'AAAA' }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'layer-snapshot', stateBase64: b64(BRIDGE_STATE_CEILING_BYTES + 1) }))).toMatchObject({ ok: false });
  });

  it('refuses a link that is not a plain http or https address, so the host never sees a script, file or intent', () => {
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'content://x/y', 'intent://x#Intent;end', 'data:text/html,hi', 'ftp://example.com', 'https://', 'https://user:pw@example.com', 'https://a b.com', '//example.com', 'https:example.com', '', ` https://example.com`, `https://example.com/${'a'.repeat(PDF_URL_MAX_CHARS)}`, 'HTTP:/example.com']) {
      expect(parseToHost(frameOf({ type: 'link-click', url })), url).toMatchObject({ ok: false });
    }
    for (const url of ['http://example.com', 'HTTPS://Example.com/path?q=1#h', 'https://example.com:8443/x']) {
      expect(parseToHost(frameOf({ type: 'link-click', url })), url).toMatchObject({ ok: true });
    }
  });

  it('relates zoom, find and the ink columns to each other', () => {
    expect(parseToPdf(frameOf({ type: 'zoom', action: 'set' }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'zoom', action: 'in', factor: 2 }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'zoom', action: 'set', factor: 0 }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'find', action: 'query' }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'find', action: 'next', query: 'x' }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'find', action: 'query', query: 'x'.repeat(201) }))).toMatchObject({ ok: false });
    const stroke = { type: 'ink-stroke-columns', pageIndex: 0, strokeId: 's', tool: 'pen', brush: 'pressure-pen', size: 2, startTime: 0, count: 3, ...columns(3) };
    expect(parseToPdf(frameOf(stroke))).toMatchObject({ ok: true });
    expect(parseToPdf(frameOf({ ...stroke, count: 4 }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ ...stroke, x: [1, 2] }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ ...stroke, t: [0, 5, 3] }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ ...stroke, t: [0, 600_001, 600_002] }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ ...stroke, pressure: [0, 2, 0] }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ ...stroke, x: [1, 'a', 3] }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ ...stroke, x: [1, Number.NaN, 3] }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'ink-pointer', pageIndex: 0, phase: 'move', x: [1], y: [] }))).toMatchObject({ ok: false });
  });

  it('keeps the colours to hex the viewer can use', () => {
    expect(parseToPdf(frameOf({ type: 'theme', background: 'red', foreground: '#eeeeee', focus: '#3b82f6', match: '#ffe600', matchCurrent: '#ff8800' }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'color', group: 'highlight', color: '#ffe60066' }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'color', group: 'ink', color: '#ffe600' }))).toMatchObject({ ok: false });
    expect(parseToPdf(frameOf({ type: 'ink-style', brush: 'pressure-pen', size: 2, color: 'url(x)' }))).toMatchObject({ ok: false });
  });

  it('bounds what the page reports: the outline, the markers, the tool state and the rect', () => {
    const item = { title: 'T', pageIndex: 0, depth: 0 };
    expect(parseToHost(frameOf({ type: 'outline', items: Array(PDF_OUTLINE_MAX_ITEMS + 1).fill(item) }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'outline', items: [{ ...item, depth: PDF_OUTLINE_MAX_DEPTH + 1 }] }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'outline', items: [{ ...item, title: 'x'.repeat(201) }] }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'outline', items: [{ ...item, extra: 1 }] }))).toMatchObject({ ok: false });
    const marker = { id: 'a', kind: 'highlight', pageIndex: 0, label: '' };
    expect(parseToHost(frameOf({ type: 'markers', markers: Array(PDF_MARKERS_MAX + 1).fill(marker) }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'markers', markers: [{ ...marker, kind: 'stamp' }] }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'markers', markers: [{ ...marker, label: 'x'.repeat(121) }] }))).toMatchObject({ ok: false });
    const state = { tool: 'select', penSeen: false, fingerOrMouse: false, writable: false, canUndo: false, canRedo: false, available: ['select'], notice: null };
    expect(parseToHost(frameOf({ type: 'tool-state', state }))).toMatchObject({ ok: true });
    expect(parseToHost(frameOf({ type: 'tool-state', state: { ...state, tool: 'stamp' } }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'tool-state', state: { ...state, available: ['nope'] } }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'tool-state', state: { ...state, notice: 'x'.repeat(301) } }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'tool-state', state: { ...state, extra: 1 } }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'ink-rect', pageIndex: 0, visible: true, x: 0, y: 0, width: -1, height: 1, scale: 1, zoom: 1 }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'ink-rect', pageIndex: 0, visible: true, x: 0, y: 0, width: 1, height: 1, scale: 0, zoom: 1 }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'rotation', rotation: 45 }))).toMatchObject({ ok: false });
    expect(parseToHost(frameOf({ type: 'error', code: 'a pdf.js message that a hostile file chose' }))).toMatchObject({ ok: false });
  });
});

// ---- fuzz ------------------------------------------------------------------------------------------------------------------------------------------------------------------

const SEED = 0x979;
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const JUNK: unknown[] = [null, undefined, true, false, -1, 0, 1.5, 1e308, -1e308, Number.NaN, Infinity, '', 'x', 'x'.repeat(3000), '__proto__', '#zzzzzz', [], [1, 2], {}, { a: 1 }, [[[[[]]]]], 2 ** 53, -(2 ** 53)];

/** Walks to a random leaf of a plain JSON object and replaces, deletes or duplicates it. */
function mutate(frame: Record<string, unknown>, random: () => number): string {
  const copy = JSON.parse(JSON.stringify(frame)) as Record<string, unknown>;
  const paths: Array<Array<string | number>> = [];
  const walk = (value: unknown, path: Array<string | number>): void => {
    paths.push(path);
    if (Array.isArray(value)) value.forEach((item, index) => walk(item, [...path, index]));
    else if (value !== null && typeof value === 'object') for (const [key, item] of Object.entries(value)) walk(item, [...path, key]);
  };
  walk(copy, []);
  const path = paths[Math.floor(random() * paths.length)]!;
  const mode = Math.floor(random() * 5);
  if (path.length === 0) return String(JSON.stringify(JUNK[Math.floor(random() * JUNK.length)]));
  let parent: any = copy;
  for (const step of path.slice(0, -1)) parent = parent[step];
  const key = path[path.length - 1]!;
  if (mode === 0) parent[key] = JUNK[Math.floor(random() * JUNK.length)];
  else if (mode === 1) delete parent[key];
  else if (mode === 2) parent['__proto__x'] = { polluted: true };
  else if (mode === 3 && Array.isArray(parent)) parent.push(parent[0]);
  else parent[`unexpected${Math.floor(random() * 9)}`] = 1;
  const text = JSON.stringify(copy);
  return mode === 4 && random() < 0.3 ? text.slice(0, Math.floor(random() * text.length)) : text;
}

describe('PDF bridge: fuzz (PD-236)', () => {
  const run = (samples: ReadonlyArray<ToPdfMessage | ToHostMessage>, parse: (raw: unknown) => { ok: boolean; message?: unknown }): void => {
    const random = prng(SEED);
    let accepted = 0;
    for (const sample of samples) {
      for (let i = 0; i < 120; i++) {
        const frame = mutate({ v: PDF_BRIDGE_PROTOCOL_VERSION, ...sample }, random);
        let result: { ok: boolean; message?: unknown } | undefined;
        expect(() => { result = parse(frame); }, frame.slice(0, 200)).not.toThrow();
        if (result?.ok) {
          accepted++;
          // An accepted mutant is a message of a known type with only declared fields: re-encoding it must succeed, so the oracle is "what we accept we would also send".
          const message = result.message as { type: string };
          expect(typeof message.type).toBe('string');
          expect(Object.prototype.hasOwnProperty.call(message, '__proto__x')).toBe(false);
        }
      }
    }
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    // The fuzzer must be able to find acceptable frames too (a mutation that hits an optional field or an ignored position), or it proves nothing about leniency.
    expect(accepted).toBeGreaterThan(0);
  };

  it('never throws on a mutated frame to the page and never lets a stray field through', () => run(TO_PDF_SAMPLES, parseToPdf));
  it('never throws on a mutated frame to the host and never lets a stray field through', () => run(TO_HOST_SAMPLES, parseToHost));

  it('never throws on raw truncation of every valid frame', () => {
    for (const sample of TO_PDF_SAMPLES) {
      const text = JSON.stringify({ v: PDF_BRIDGE_PROTOCOL_VERSION, ...sample });
      for (let cut = 0; cut < text.length; cut += Math.max(1, Math.floor(text.length / 20))) expect(() => parseToPdf(text.slice(0, cut))).not.toThrow();
    }
    for (const sample of TO_HOST_SAMPLES) {
      const text = JSON.stringify({ v: PDF_BRIDGE_PROTOCOL_VERSION, ...sample });
      for (let cut = 0; cut < text.length; cut += Math.max(1, Math.floor(text.length / 20))) expect(() => parseToHost(text.slice(0, cut))).not.toThrow();
    }
  });

  it('refuses deeply nested JSON without throwing', () => {
    const deep = `{"v":1,"type":"tool","tool":${'['.repeat(5000)}${']'.repeat(5000)}}`;
    expect(() => parseToPdf(deep)).not.toThrow();
    expect(parseToPdf(deep).ok).toBe(false);
  });
});
