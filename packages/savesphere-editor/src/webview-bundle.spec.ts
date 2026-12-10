import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { JSDOM } from 'jsdom';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { updateToBase64 } from '@dude-devtools/savesphere-doc';
import { buildWebviewHtml } from '../build-webview.mjs';
import { encodeToEditor, parseToNative, type ToEditorMessage, type ToNativeMessage } from './bridge.js';

const assetPath = path.resolve(import.meta.dirname, '..', '..', '..', 'apps', 'mobile', 'assets', 'savesphere-editor', 'index.html');

/** Recorded at Milestone 862 (1.17 MB raw, 0.51 MB gzip: the KaTeX woff2 fonts, KaTeX and the Tiptap/ProseMirror/Yjs stack). */
const RAW_BUDGET_BYTES = 1.4 * 1024 * 1024;
const GZIP_BUDGET_BYTES = 0.65 * 1024 * 1024;

// Namespace URIs and two strings inside library error messages; none is fetched.
const INERT_URLS = new Set(['http://www.w3.org/2000/svg', 'http://www.w3.org/1998/Math/MathML', 'https://prosemirror.net/docs/guide/', 'https://github.com/yjs/yjs/issues/438']);

let html = '';

beforeAll(async () => {
  html = await buildWebviewHtml();
}, 60000);

interface Page {
  dom: JSDOM;
  /** Frames the page posted to native, parsed. */
  posted: ToNativeMessage[];
  send(message: ToEditorMessage): void;
}

const pages: Page[] = [];

/** Load the built single-file HTML the way the WebView does: scripts run, the page may reach native only through `ReactNativeWebView`. */
function loadPage(): Page {
  const posted: ToNativeMessage[] = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    beforeParse(window) {
      Object.assign(window, { TextEncoder, TextDecoder });
      (window as unknown as { ReactNativeWebView: unknown }).ReactNativeWebView = {
        postMessage: (frame: string) => {
          const parsed = parseToNative(frame);
          if (!parsed.ok) throw new Error(`the page posted an invalid frame: ${parsed.detail}`);
          posted.push(parsed.message);
        },
      };
    },
  });
  const page: Page = {
    dom,
    posted,
    send(message) {
      const encoded = encodeToEditor(message);
      if (!encoded.ok) throw new Error(encoded.detail);
      // Android delivers frames as a `message` event on `document`.
      dom.window.document.dispatchEvent(Object.assign(new dom.window.Event('message'), { data: encoded.frame }));
    },
  };
  pages.push(page);
  return page;
}

const tick = (ms = 0): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

afterEach(() => {
  while (pages.length) pages.pop()!.dom.window.close();
});

describe('single-file WebView bundle (spike 862)', () => {
  it('is fresh against the committed asset', () => {
    expect(readFileSync(assetPath, 'utf8')).toBe(html);
  });

  it('is one self-contained file within the recorded size', () => {
    const raw = Buffer.byteLength(html);
    expect(raw).toBeLessThan(RAW_BUDGET_BYTES);
    expect(gzipSync(html, { level: 9 }).length).toBeLessThan(GZIP_BUDGET_BYTES);
    // No external script, stylesheet, image, import or font reference; every font is a data URI.
    const markup = html.replace(/<script>[\s\S]*<\/script>/, '<script></script>');
    expect(markup).not.toMatch(/<script[^>]*\ssrc=|<link\b|<img\b|<iframe\b|@import|<base\b/i);
    expect(html).not.toMatch(/url\((?!data:)/);
    const urls = (html.match(/https?:\/\/[A-Za-z0-9./_-]+/g) ?? []).filter(url => !INERT_URLS.has(url));
    expect(urls).toEqual([]);
    expect(html).not.toMatch(/\bwindow\.fetch\b|globalThis\.fetch\b|XMLHttpRequest|new WebSocket|importScripts|sendBeacon/);
  });

  it('allows only its own inline script by hash and no network', () => {
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? '';
    const hash = createHash('sha256').update(script).digest('base64');
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).not.toMatch(/unsafe-eval|https?:/);
  });

  it('announces ready, then round-trips init -> update between two WebViews through the bridge', async () => {
    const a = loadPage();
    const b = loadPage();
    expect(a.posted).toEqual([{ type: 'ready', protocol: 1 }]);
    a.send({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' });
    b.send({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' });
    const hostA = (a.dom.window as unknown as { saveSphereHost: { editor(): { commands: { setContent(html: string): boolean }; getJSON(): unknown }; flush(): void } }).saveSphereHost;
    const hostB = (b.dom.window as unknown as { saveSphereHost: typeof hostA }).saveSphereHost;

    hostA.editor().commands.setContent('<h2>Plan</h2><p>First [[paragraph]]</p>');
    await tick(10);
    hostA.flush();
    const updates = a.posted.filter((message): message is Extract<ToNativeMessage, { type: 'update' }> => message.type === 'update');
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.map(update => update.seq)).toEqual(updates.map((_update, index) => index + 1));
    const last = updates[updates.length - 1]!;
    expect(last.passages.map(p => p.text)).toEqual(['Plan', 'First [[paragraph]]']);
    expect(last.passages.every(p => p.blockId.length > 5)).toBe(true);

    // Native relays the updates to the other WebView; it must not echo them back as updates.
    const before = b.posted.length;
    for (const update of updates) b.send({ type: 'remote-update', updateBase64: update.updateBase64 });
    await tick(10);
    hostB.flush();
    expect(b.posted.length).toBe(before);
    expect(hostB.editor().getJSON()).toEqual(hostA.editor().getJSON());
  });

  it('opens from a stored state, answers a snapshot request, and reports bad frames as errors', async () => {
    const a = loadPage();
    a.send({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' });
    const hostA = (a.dom.window as unknown as { saveSphereHost: { editor(): { commands: { setContent(html: string): boolean } } } }).saveSphereHost;
    hostA.editor().commands.setContent('<p>Stored text</p>');
    a.send({ type: 'request-snapshot' });
    const snapshot = a.posted.find((message): message is Extract<ToNativeMessage, { type: 'snapshot' }> => message.type === 'snapshot');
    expect(snapshot?.passages.map(p => p.text)).toEqual(['Stored text']);

    const b = loadPage();
    b.send({ type: 'init', itemId: 'item-1', readOnly: true, stateBase64: snapshot!.stateBase64 });
    const hostB = (b.dom.window as unknown as { saveSphereHost: { editor(): { getText(): string; isEditable: boolean } } }).saveSphereHost;
    expect(hostB.editor().getText()).toBe('Stored text');
    expect(hostB.editor().isEditable).toBe(false);

    b.dom.window.document.dispatchEvent(Object.assign(new b.dom.window.Event('message'), { data: '{"v":9,"type":"init"}' }));
    b.dom.window.document.dispatchEvent(Object.assign(new b.dom.window.Event('message'), { data: 'garbage' }));
    b.send({ type: 'init', itemId: 'item-2', readOnly: false, stateBase64: updateToBase64(new Uint8Array([255, 255, 255, 255])) });
    const errors = b.posted.filter((message): message is Extract<ToNativeMessage, { type: 'error' }> => message.type === 'error');
    expect(errors.map(error => error.code)).toEqual(['unsupported-version', 'malformed-frame', 'init-failed']);
  });

  it('applies a remote-updates batch and a remote-state without echo, then reports derived data once', async () => {
    const a = loadPage();
    a.send({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' });
    const hostA = (a.dom.window as unknown as { saveSphereHost: { editor(): { commands: { setContent(html: string): boolean }; getText(): string }; flush(): void } }).saveSphereHost;
    hostA.editor().commands.setContent('<p>Batch text</p>');
    await tick(10);
    hostA.flush();
    const updates = a.posted.filter((message): message is Extract<ToNativeMessage, { type: 'update' }> => message.type === 'update');
    const snapshotFrame = (() => {
      a.send({ type: 'request-snapshot' });
      return a.posted.find((message): message is Extract<ToNativeMessage, { type: 'snapshot' }> => message.type === 'snapshot')!;
    })();

    const b = loadPage();
    b.send({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' });
    const hostB = (b.dom.window as unknown as { saveSphereHost: typeof hostA }).saveSphereHost;
    const before = b.posted.length;
    b.send({ type: 'remote-updates', updates: updates.map(update => update.updateBase64) });
    expect(hostB.editor().getText()).toBe('Batch text');
    await tick(260);
    hostB.flush();
    // No echo as an update; one `derived` frame carries the passages so native can clear its stale mark.
    const after = b.posted.slice(before);
    expect(after.map(message => message.type)).toEqual(['derived']);
    expect(after[0]).toMatchObject({ type: 'derived', passages: [{ fieldKind: 'paragraph', text: 'Batch text' }] });

    const c = loadPage();
    c.send({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' });
    const hostC = (c.dom.window as unknown as { saveSphereHost: typeof hostA }).saveSphereHost;
    c.send({ type: 'remote-state', stateBase64: snapshotFrame.stateBase64 });
    expect(hostC.editor().getText()).toBe('Batch text');
    await tick(260);
    expect(c.posted.filter(message => message.type === 'update')).toEqual([]);
    expect(c.posted.at(-1)?.type).toBe('derived');
  });

  it('turns a tap on a wikilink into open-link and swallows every other link', () => {
    const a = loadPage();
    a.send({ type: 'init', itemId: 'item-1', readOnly: true, stateBase64: '' });
    const host = (a.dom.window as unknown as { saveSphereHost: { editor(): { commands: { setContent(html: string): boolean } } } }).saveSphereHost;
    host.editor().commands.setContent(
      '<p>See <a data-wikilink="" data-target-item-id="item-2" data-target-block-id="b9">Two</a>, <a data-wikilink="" data-target-text="Nowhere">Nowhere</a> and <a href="https://example.com/x">site</a></p>',
    );
    const anchors = Array.from(a.dom.window.document.querySelectorAll('.ProseMirror a'));
    expect(anchors).toHaveLength(3);
    const taps = anchors.map(anchor => {
      const event = new a.dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
      anchor.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(taps).toEqual([true, true, true]);
    expect(a.posted.filter(message => message.type !== 'ready')).toEqual([{ type: 'open-link', targetItemId: 'item-2', targetBlockId: 'b9' }]);
  });
});
