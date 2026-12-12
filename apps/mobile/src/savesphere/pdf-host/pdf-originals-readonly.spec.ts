import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Track B suite: the Android PDF path can only READ the original (32-SS4, Milestone 982, PD-225, PD-226). The native byte server and its helpers hold no file writer, the WebView page's only network primitive is the
 * ranged GET of the one blob URL (no method, no body), and the React Native side never names an upload or a replacement of the attachment while a PDF is open. The runtime proof of the bridge is
 * `pdf-host.spec.ts`; the Hub and package legs of the same rule are in their workspaces.
 */
const repo = path.resolve(__dirname, '../../../../..');
const kotlinDir = path.join(repo, 'apps/mobile/modules/dude-devtools-pdf/android/src/main/java/expo/modules/dudedevtoolspdf');
const strip = (code: string): string => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('the Android PDF byte server is read-only', () => {
  const files = readdirSync(kotlinDir).filter((name) => name.endsWith('.kt'));
  it('finds the module sources', () => expect(files).toEqual(expect.arrayContaining(['BlobServer.kt', 'BlobClient.kt', 'RangeParser.kt', 'PrivatePath.kt'])));

  it.each(files)('%s names no file writer, deleter or mover and no network client', (name) => {
    const code = strip(readFileSync(path.join(kotlinDir, name), 'utf8'));
    for (const [what, pattern] of [
      ['an output stream', /\b(?:FileOutputStream|FileWriter|BufferedWriter|OutputStreamWriter|openFileOutput|Files\.write|Files\.newOutputStream|writeBytes|writeText|appendText|appendBytes)\b/],
      ['a read-write RandomAccessFile', /RandomAccessFile\s*\([^)]*["']rw/],
      ['a delete, rename or move', /\.(?:delete|deleteRecursively|renameTo|moveTo|copyTo)\s*\(/],
      ['a network client', /\b(?:HttpURLConnection|OkHttp|URL\s*\(|Socket\s*\()/],
      ['logging', /\bLog\./],
    ] as const) expect(pattern.test(code), `${name} must not use ${what}`).toBe(false);
  });

  it('serves a file through a read-only stream only', () => {
    const code = strip(readFileSync(path.join(kotlinDir, 'BlobServer.kt'), 'utf8'));
    expect(/FileInputStream|RandomAccessFile|inputStream|FileChannel|skip\(/.test(code)).toBe(true);
  });
});

describe('the PDF WebView page and the screen never write the attachment', () => {
  it('the page host\'s one fetch is a ranged GET of the blob URL: no method, no body, no credentials, redirects refused', () => {
    const code = strip(readFileSync(path.join(repo, 'packages/savesphere-editor/src/pdf-host.ts'), 'utf8'));
    const fetchCalls = code.match(/fetchFn\([^;]*;/g) ?? [];
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toMatch(/PDF_BLOB_URL\}\?b=\$\{begin\}&e=\$\{end - 1\}/);
    expect(fetchCalls[0]).toMatch(/credentials: 'omit'/);
    expect(fetchCalls[0]).toMatch(/redirect: 'error'/);
    expect(fetchCalls[0]).not.toMatch(/method|body/);
    expect(/XMLHttpRequest|sendBeacon|WebSocket|indexedDB|localStorage|writeFile|createWritable/.test(code)).toBe(false);
  });

  it('the controller and the screen call no upload, replace, trash or delete method of the replica or the Hub port', () => {
    for (const file of ['apps/mobile/src/savesphere/pdf-host/controller.ts', 'apps/mobile/src/savesphere/pdf-host/source.ts', 'apps/mobile/src/savesphere/pdf-host/native.ts']) {
      const code = strip(readFileSync(path.join(repo, file), 'utf8'));
      expect(/\b(?:upload\w*|replaceAttachment|addAttachment|deleteAttachment|trashAttachment|removeAttachment|writeAttachment|storeBlob|putBlob)\s*\(/i.test(code), file).toBe(false);
    }
  });
});
