import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { JSDOM } from 'jsdom';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ANNOTATION_KINDS } from '@dude-devtools/savesphere-pdf/anchors';
import { ANNOTATION_TOOLS, PDF_ERROR_MESSAGES } from '@dude-devtools/savesphere-pdf/viewer';
import { buildPdfWebviewHtml, classicWorkerSource } from '../build-pdf-webview.mjs';
import {
  PDF_BLOB_ORIGIN as BRIDGE_BLOB_ORIGIN,
  PDF_BRIDGE_ANNOTATION_KINDS,
  PDF_BRIDGE_COLOR_GROUPS,
  PDF_BRIDGE_PROTOCOL_VERSION,
  PDF_BRIDGE_TOOLS,
  encodeToPdf,
  parseToHost,
  type ToHostMessage,
  type ToPdfMessage,
} from './bridge.js';

const assetPath = path.resolve(import.meta.dirname, '..', '..', '..', 'apps', 'mobile', 'assets', 'savesphere-pdf', 'index.html');

/** Recorded at Milestone 979: 2.28 MiB raw, 0.69 MiB gzip (the pdf.js legacy library and its 1.27 MiB classic worker as a string, the viewer, the tools, the ink engine and Yjs). */
const RAW_BUDGET_BYTES = 3 * 1024 * 1024;
const GZIP_BUDGET_BYTES = 1 * 1024 * 1024;

/** Hosts that appear in the bundle only as namespace URIs, documentation links, licence text, test strings inside libraries, or the one blob origin. None is fetched. */
const INERT_HOSTS = new Set([
  'www.w3.org', 'www.xfa.org', 'ns.adobe.com', 'www.apache.org', 'github.com', 'prosemirror.net', 'example.com', 'foo.bar', 'a', 'x', 'pdf-blob.invalid',
]);

let html = '';

beforeAll(async () => {
  html = await buildPdfWebviewHtml();
}, 60000);

interface Page {
  dom: JSDOM;
  posted: ToHostMessage[];
  raw: string[];
  send(message: ToPdfMessage): void;
}
const pages: Page[] = [];

function loadPage(): Page {
  const posted: ToHostMessage[] = [];
  const raw: string[] = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    beforeParse(window) {
      // What pdf.js needs at import time and jsdom lacks; the worker is a stand-in (nothing here opens a document).
      Object.assign(window, { TextEncoder, TextDecoder, Response, Request, Headers, fetch: globalThis.fetch, ReadableStream, structuredClone, Worker: class { terminate(): void {} } });
      // jsdom has no object URLs; the WebView does.
      (window.URL as unknown as { createObjectURL: (blob: Blob) => string }).createObjectURL = () => 'blob:stand-in';
      (window as unknown as { ReactNativeWebView: unknown }).ReactNativeWebView = {
        postMessage: (frame: string) => {
          raw.push(frame);
          const parsed = parseToHost(frame);
          if (!parsed.ok) throw new Error(`the page posted an invalid frame: ${parsed.detail}`);
          posted.push(parsed.message);
        },
      };
    },
  });
  const page: Page = {
    dom, posted, raw,
    send(message) {
      const encoded = encodeToPdf(message);
      if (!encoded.ok) throw new Error(encoded.detail);
      // Android delivers frames as a `message` event on `document`.
      dom.window.document.dispatchEvent(Object.assign(new dom.window.Event('message'), { data: encoded.frame }));
    },
  };
  pages.push(page);
  return page;
}

afterEach(() => {
  while (pages.length) pages.pop()!.dom.window.close();
});

describe('single-file PDF WebView bundle (Milestone 979)', () => {
  it('is fresh against the committed asset', () => {
    expect(readFileSync(assetPath, 'utf8')).toBe(html);
  });

  it('is one self-contained file within the recorded size, with no external reference', () => {
    expect(Buffer.byteLength(html)).toBeLessThan(RAW_BUDGET_BYTES);
    expect(gzipSync(html, { level: 9 }).length).toBeLessThan(GZIP_BUDGET_BYTES);
    const markup = html.replace(/<script>[\s\S]*<\/script>/, '<script></script>');
    expect(markup).not.toMatch(/<script[^>]*\ssrc=|<link\b|<img\b|<iframe\b|@import|<base\b/i);
    expect(markup).not.toMatch(/url\((?!data:)/);
    const hosts = new Set((html.match(/https?:\/\/[A-Za-z0-9.-]+/g) ?? []).map(url => url.replace(/^https?:\/\//, '')));
    expect([...hosts].filter(host => !INERT_HOSTS.has(host))).toEqual([]);
    // No network or script-loading primitive the page itself could use beyond the one range fetch.
    expect(html).not.toMatch(/new WebSocket|importScripts\(|sendBeacon|EventSource\(/);
  });

  it('allows only its own inline script by hash, a blob worker and the one blob origin, with no unsafe-eval', () => {
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? '';
    const hash = createHash('sha256').update(script).digest('base64');
    expect(csp).toBe(
      `default-src 'none'; script-src 'sha256-${hash}'; worker-src blob:; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; connect-src ${BRIDGE_BLOB_ORIGIN}; form-action 'none'; base-uri 'none'`,
    );
    expect(csp).not.toMatch(/unsafe-eval|connect-src[^;]*(\*|http:|'self')/);
    // Exactly one connect-src host, and it is the one the bridge and the native wrapper name.
    expect([...csp.matchAll(/https?:\/\/[^\s;]+/g)].map(match => match[0])).toEqual([BRIDGE_BLOB_ORIGIN]);
    expect(BRIDGE_BLOB_ORIGIN).toBe('https://pdf-blob.invalid');
  });

  it('inlines pdf.js\'s legacy worker as a classic script: no import.meta, no module syntax', () => {
    const worker = classicWorkerSource();
    expect(worker).not.toMatch(/import\.meta/);
    expect(worker).not.toMatch(/(^|[;}\n])\s*export\s*[{*]/);
    expect(worker).toContain('self.location.href');
    expect(worker.length).toBeGreaterThan(500_000);
    // The bundle creates it as a plain blob worker (a module worker from a blob: URL fails under about:blank): no `type` option beside the object URL.
    expect(html).toContain('new Worker(URL.createObjectURL(new Blob([');
    expect(html).toContain('],{type:"text/javascript"})))');
    expect(html).not.toMatch(/import\.meta/);
  });

  it('mirrors the viewer package\'s closed sets in the bridge', () => {
    expect([...PDF_BRIDGE_TOOLS]).toEqual([...ANNOTATION_TOOLS]);
    expect([...PDF_BRIDGE_ANNOTATION_KINDS]).toEqual([...ANNOTATION_KINDS]);
    expect([...PDF_BRIDGE_COLOR_GROUPS]).toEqual(['highlight', 'underline', 'strikeout', 'note', 'textbox']);
  });

  it('keeps the Android viewer\'s calm error sentences identical to the web viewer\'s (apps/mobile may not import savesphere-pdf)', () => {
    const mobile = readFileSync(path.resolve(import.meta.dirname, '..', '..', '..', 'apps', 'mobile', 'src', 'savesphere', 'pdf-host', 'errors.ts'), 'utf8');
    for (const [kind, sentence] of Object.entries(PDF_ERROR_MESSAGES)) expect(mobile, kind).toContain(`${kind === 'too-large' ? "'too-large'" : kind}: '${sentence}'`);
  });

  it('announces ready with the protocol version and answers bad frames with closed error words, never text', () => {
    const page = loadPage();
    expect(page.posted).toEqual([{ type: 'ready', protocol: PDF_BRIDGE_PROTOCOL_VERSION }]);
    page.dom.window.document.dispatchEvent(Object.assign(new page.dom.window.Event('message'), { data: '{"v":9,"type":"open"}' }));
    page.dom.window.document.dispatchEvent(Object.assign(new page.dom.window.Event('message'), { data: 'garbage' }));
    page.dom.window.dispatchEvent(Object.assign(new page.dom.window.Event('message'), { data: '{"v":1,"type":"zzz"}' }));
    expect(page.posted.filter(m => m.type === 'error').map(m => (m as { code: string }).code)).toEqual(['bad-version', 'bad-frame', 'bad-frame']);
  });

  it('applies a theme and opens the viewer on #viewer without any network request', async () => {
    const page = loadPage();
    const requests: unknown[] = [];
    (page.dom.window as unknown as { fetch: unknown }).fetch = (...args: unknown[]) => { requests.push(args); return Promise.reject(new Error('no network in a test')); };
    page.send({ type: 'theme', background: '#101010', foreground: '#eeeeee', focus: '#3b82f6', match: '#ffe600', matchCurrent: '#ff8800' });
    expect(page.dom.window.document.documentElement.style.getPropertyValue('--pdfv-focus')).toBe('#3b82f6');
    page.send({ type: 'open', length: 5000 });
    expect(page.dom.window.document.querySelector('#viewer .pdfv')).not.toBeNull();
    // Opening starts pdf.js, which asks for ranges only through the one URL (none was answered here, so any request is refused).
    await new Promise(resolve => setTimeout(resolve, 20));
    for (const [url] of requests as Array<[string]>) expect(String(url)).toMatch(/^https:\/\/pdf-blob\.invalid\/doc\.pdf\?b=\d+&e=\d+$/);
    expect(page.raw.every(frame => frame.length < 4096)).toBe(true);
  });
});
