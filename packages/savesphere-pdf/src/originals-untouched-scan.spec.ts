import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Track B suite: the PDF is never rewritten, by ANY code of this package (32-SS4, Milestone 982, PD-218, PD-226). `viewer/tools/no-blob-writes.spec.ts` (Milestone 978) scans the annotation tools; this scan
 * covers the rest: the annotation model and its passages (no I/O at all, so `Yjs` and pure functions only), and the viewer core, which may READ bytes (pdf.js, a host-supplied range reader) but names no
 * network, storage, upload or file-write primitive of its own. The Hub, Android and web legs of the same rule are in their workspaces.
 */
const root = join(dirname(fileURLToPath(import.meta.url)));
function sourcesIn(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === '__fixtures__' ? [] : sourcesIn(full);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [full] : [];
  });
}
const strip = (code: string): string => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const FORBIDDEN: ReadonlyArray<readonly [string, RegExp]> = [
  ['fetch', /\bfetch\s*\(/],
  ['XMLHttpRequest', /\bXMLHttpRequest\b/],
  ['sendBeacon', /\bsendBeacon\b/],
  ['WebSocket', /\bWebSocket\b/],
  ['a blob upload or replacement', /\b(?:uploadFile|uploadBlob|putBlob|addAttachment|replaceAttachment|saveSphereUpload\w*|saveSphereReplace\w*)\b/],
  ['a blob route', /\/blobs?\b/],
  ['indexedDB or web storage', /\b(?:indexedDB|localStorage|sessionStorage)\b/],
  ['a file write', /\b(?:writeFile\w*|appendFile\w*|createWritable|showSaveFilePicker|createWriteStream|unlink\w*|rename\w*)\b/],
  ['a Node file system import', /from\s+['"](?:node:)?(?:fs|fs\/promises)['"]/],
  ['an object URL of the bytes', /\bURL\.createObjectURL\b/],
];

describe('nothing in @dude-devtools/savesphere-pdf can rewrite, upload or store the PDF', () => {
  const files = sourcesIn(root);
  it('finds the model, the passages, the viewer core and the tools', () => {
    const names = files.map((f) => relative(root, f).replace(/\\/g, '/'));
    expect(names).toEqual(expect.arrayContaining(['layer.ts', 'passages.ts', 'viewer/session.ts', 'viewer/pdf-viewer.ts', 'viewer/tools/annotation-tools.ts']));
    expect(files.length).toBeGreaterThan(30);
  });

  it.each(files.map((f) => [relative(root, f).replace(/\\/g, '/'), f] as const))('%s names no network, storage, upload or file-write primitive', (name, file) => {
    const code = strip(readFileSync(file, 'utf8'));
    for (const [what, pattern] of FORBIDDEN) expect(pattern.test(code), `${name} must not use ${what}`).toBe(false);
  });

  it('the annotation model and passages import no DOM, no pdf.js and no I/O package: they can only produce Yjs updates', () => {
    for (const name of ['layer.ts', 'passages.ts', 'anchors.ts', 'annotations.ts', 'limits.ts', 'validate.ts', 'identity.ts']) {
      const code = strip(readFileSync(join(root, name), 'utf8'));
      expect(/from\s+['"](?:pdfjs-dist|node:)/.test(code), name).toBe(false);
      expect(/\b(?:document|window|navigator)\./.test(code), `${name} touches the DOM`).toBe(false);
    }
  });
});
