import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from './layer-binding.js';

/**
 * The PDF is never rewritten (PD-218, PD-226): annotations live in their own document, and the tool code has no way to reach the blob store. A source scan pins the framework-free tool code (it must not
 * name a network or storage primitive), and a runtime check pins that taking the layer's hash leaves the bytes alone.
 */
const here = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(here).filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'));

const FORBIDDEN: ReadonlyArray<readonly [string, RegExp]> = [
  ['fetch', /\bfetch\s*\(/],
  ['XMLHttpRequest', /\bXMLHttpRequest\b/],
  ['sendBeacon', /\bsendBeacon\b/],
  ['WebSocket', /\bWebSocket\b/],
  ['a blob upload', /\b(?:uploadFile|uploadBlob|putBlob|addAttachment|replaceAttachment|saveSphereUpload\w*|saveSphereReplace\w*)\b/],
  ['a blob route', /\/blobs?\b/],
  ['indexedDB', /\bindexedDB\b/],
  ['a file write', /\b(?:writeFile|createWritable|showSaveFilePicker)\b/],
];

describe('annotation tools never write the PDF or its blob', () => {
  it('finds the tool sources', () => {
    expect(sources).toEqual(expect.arrayContaining(['annotation-tools.ts', 'markup.ts', 'layer-binding.ts', 'undo.ts']));
  });

  it.each(sources)('%s names no network, storage or file-write primitive', (name) => {
    const code = readFileSync(join(here, name), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const [what, pattern] of FORBIDDEN) expect(pattern.test(code), `${name} must not use ${what}`).toBe(false);
  });

  it('hashing the bytes leaves them exactly as they were', async () => {
    const bytes = new Uint8Array(4096).map((_, i) => (i * 31) % 251);
    const copy = bytes.slice();
    const digest = (algorithm: 'SHA-256', data: Uint8Array): Promise<ArrayBuffer> => crypto.subtle.digest(algorithm, data as BufferSource);
    const before = await sha256Hex(bytes, digest);
    expect(bytes).toEqual(copy);
    expect(await sha256Hex(bytes, digest)).toBe(before);
  });
});
