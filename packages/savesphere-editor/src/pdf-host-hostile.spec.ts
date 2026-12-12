// @vitest-environment jsdom
import { deflateSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { PdfJsModule } from '@dude-devtools/savesphere-pdf/viewer';
import { PDF_BRIDGE_ERRORS, encodeToPdf, parseToHost, type ToHostMessage } from './bridge.js';
import { createPdfHost, type PdfHost } from './pdf-host.js';

/**
 * Track B suite: hostile PDFs through the Android page's open path (32-SS4, Milestone 982, PD-225, PD-236). The REAL page host, the REAL viewer and the REAL pdf.js (legacy build, in Node) read the bytes
 * through the host's range reader exactly as the WebView would (one blob URL with the range in the query); every file ends in a `document` frame or exactly one `error` frame whose code is in the closed bridge
 * set (never `bad-frame` or `bad-version`, which belong to the protocol), every frame the host posts parses, and nothing hangs.
 */
const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');
function assemble(objects: Array<Buffer | string>, root = 1): Buffer {
  const parts: Buffer[] = [latin1('%PDF-1.4\n')];
  const offsets: number[] = [];
  let length = parts[0]!.length;
  objects.forEach((body, index) => {
    offsets.push(length);
    const chunk = Buffer.concat([latin1(`${index + 1} 0 obj\n`), typeof body === 'string' ? latin1(body) : body, latin1('\nendobj\n')]);
    parts.push(chunk);
    length += chunk.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  parts.push(latin1(`${xref}trailer\n<< /Size ${objects.length + 1} /Root ${root} 0 R >>\nstartxref\n${length}\n%%EOF\n`));
  return Buffer.concat(parts);
}
const page = (extra = ''): string => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${extra} >>`;
const doc = (pageDict = page(), catalog = ''): Buffer => assemble([`<< /Type /Catalog /Pages 2 0 R ${catalog} >>`, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', pageDict]);
const many = (count: number): Buffer => assemble([
  '<< /Type /Catalog /Pages 2 0 R >>',
  `<< /Type /Pages /Kids [${Array.from({ length: count }, (_, i) => `${i + 3} 0 R`).join(' ')}] /Count ${count} >>`,
  ...Array.from({ length: count }, () => page()),
]);
const whole = doc();

const corpus: Array<[string, () => Uint8Array, ReadonlyArray<string> | null]> = [
  ['not a PDF at all', () => latin1('this is a text file, not a PDF'), ['invalid', 'unexpected']],
  ['a header and nothing else', () => latin1('%PDF-1.7\n'), ['invalid', 'unexpected']],
  ['binary noise after a header', () => Buffer.concat([latin1('%PDF-1.4\n'), Buffer.from(Array.from({ length: 2048 }, (_, i) => (i * 131 + 7) % 256))]), ['invalid', 'unexpected']],
  ['a valid file cut in half', () => whole.subarray(0, Math.floor(whole.length / 2)), ['invalid', 'unexpected']],
  ['a valid file cut at 99 percent', () => whole.subarray(0, Math.floor(whole.length * 0.99)), null],
  ['a page tree that lists itself', () => assemble(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [2 0 R 3 0 R] /Count 2 >>', page()]), null],
  ['an enormous MediaBox', () => doc(page().replace('[0 0 612 792]', '[0 0 1000000000000000 1000000000000000]')), null],
  ['JavaScript and Launch actions', () => doc(page('/AA << /O << /S /JavaScript /JS (app.alert\\(1\\)) >> >>'), '/OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >>'), null],
  ['a content stream bomb', () => assemble(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', page('/Contents 4 0 R'), Buffer.concat([latin1('<< /Filter /FlateDecode /Length 0 >>\nstream\n'), deflateSync(Buffer.alloc(64 * 1024 * 1024), { level: 9 }), latin1('\nendstream')])]), null],
  ['more pages than the viewer opens', () => many(10_001), ['too-large']],
];

type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let real: Pdfjs;
/** jsdom's `ArrayBuffer` is not the one `structuredClone` returns, and pdf.js's fake worker clones every message: give pdf.js Node's own for the duration of the spec (a test-environment seam, not a product one). */
const jsdomArrayBuffer = globalThis.ArrayBuffer;
/** jsdom has no canvas: a context that accepts every call and keeps every assignment lets the viewer's page render run to the end on the blank and hostile pages (nothing here looks at pixels). */
const realGetContext = HTMLCanvasElement.prototype.getContext;
function stubContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const values = new Map<PropertyKey, unknown>([['canvas', canvas]]);
  const noop = (): undefined => undefined;
  return new Proxy({}, {
    get: (_t, prop) => (values.has(prop) ? values.get(prop) : prop === 'measureText' ? () => ({ width: 0 }) : prop === 'getTransform' ? () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) : noop),
    set: (_t, prop, value) => { values.set(prop, value); return true; },
  }) as unknown as CanvasRenderingContext2D;
}
beforeAll(async () => {
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement) { return stubContext(this); } as never;
  (globalThis as { ArrayBuffer: unknown }).ArrayBuffer = Buffer.alloc(0).buffer.constructor;
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    real = await import('pdfjs-dist/legacy/build/pdf.mjs');
    (globalThis as Record<string, unknown>)['pdfjsWorker'] ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  } finally {
    console.warn = warn;
  }
});

const hosts: PdfHost[] = [];
afterAll(() => { (globalThis as { ArrayBuffer: unknown }).ArrayBuffer = jsdomArrayBuffer; HTMLCanvasElement.prototype.getContext = realGetContext; });
afterEach(() => { while (hosts.length) hosts.pop()!.destroy(); document.body.replaceChildren(); });

async function openHostile(bytes: Uint8Array, timeoutMs = 20_000): Promise<{ frames: ToHostMessage[]; fetched: string[] }> {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const frames: ToHostMessage[] = [];
  const fetched: string[] = [];
  let finish!: () => void;
  const terminal = new Promise<void>((resolve) => { finish = resolve; });
  // pdf.js keeps its own (fake) worker in Node: the host's `workerPort` goes to a throwaway options object.
  const throwaway = {} as Record<string, unknown>;
  const pdfjs = new Proxy(real, { get: (target, prop, receiver) => (prop === 'GlobalWorkerOptions' ? throwaway : Reflect.get(target, prop, receiver)) }) as unknown as PdfJsModule;
  const host = createPdfHost({
    element,
    pdfjs,
    post: (frame) => {
      const parsed = parseToHost(frame);
      if (!parsed.ok) throw new Error(`the host posted an invalid frame: ${parsed.detail}`);
      frames.push(parsed.message);
      if (parsed.message.type === 'document' || parsed.message.type === 'error') finish();
    },
    createWorker: () => ({ terminate: () => undefined }) as unknown as Worker,
    fetch: (async (url: string) => {
      fetched.push(url);
      const m = /[?&]b=(\d+)&e=(\d+)/.exec(url);
      if (m === null) return { status: 403, arrayBuffer: async () => new ArrayBuffer(0) };
      const slice = bytes.slice(Number(m[1]), Number(m[2]) + 1);
      return { status: 206, arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) };
    }) as unknown as typeof fetch,
    randomBytes: (count) => Uint8Array.from({ length: count }, (_, i) => (i * 31 + 7) & 0xff),
    flushDelayMs: 0,
  });
  hosts.push(host);
  const encoded = encodeToPdf({ type: 'open', length: bytes.length });
  if (!encoded.ok) throw new Error(encoded.detail);
  host.receive(encoded.frame);
  const timer = new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`no document or error frame within ${timeoutMs} ms`)), timeoutMs).unref?.(); });
  await Promise.race([terminal, timer]);
  return { frames, fetched };
}

describe('hostile PDFs through the Android page host (real viewer, real pdf.js)', () => {
  it.each(corpus.map(([name, build, expected]) => [name, build, expected] as const))('%s', async (name, build, expected) => {
    const { frames, fetched } = await openHostile(build());
    const errors = frames.filter((f): f is Extract<ToHostMessage, { type: 'error' }> => f.type === 'error');
    const opened = frames.some((f) => f.type === 'document');
    // exactly one outcome
    expect(opened !== (errors.length > 0), `${name}: a document and an error together, or neither`).toBe(true);
    if (errors.length > 0) {
      const code = errors[0]!.code;
      expect((PDF_BRIDGE_ERRORS as readonly string[]).includes(code), name).toBe(true);
      expect(['bad-frame', 'bad-version'], `${name}: a protocol error is not a document error`).not.toContain(code);
      if (expected !== null) expect(expected, `${name} -> ${code}`).toContain(code);
    } else if (expected !== null) {
      throw new Error(`${name} opened but must fail with one of ${expected.join(', ')}`);
    }
    // an inert action and a huge page are not reasons to refuse a readable file
    if (name === 'JavaScript and Launch actions' || name === 'an enormous MediaBox') expect(opened, name).toBe(true);
    if (name === 'not a PDF at all') expect(errors[0]?.code).toBe('invalid');
    // the host only ever asked for the one blob URL, with a range
    for (const url of fetched) expect(url, name).toMatch(/^https:\/\/pdf-blob\.invalid\/doc\.pdf\?b=\d+&e=\d+$/);
  }, 60_000);
});
