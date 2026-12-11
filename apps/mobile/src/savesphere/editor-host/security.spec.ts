import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEBVIEW_ORIGIN, WEBVIEW_SECURITY_PROPS, allowWebViewRequest, editorSource, webViewTextZoom } from './security';

const bundle = readFileSync(path.resolve(__dirname, '..', '..', '..', 'assets', 'savesphere-editor', 'index.html'), 'utf8');

describe('WEBVIEW_SECURITY_PROPS (Milestone 881 decision)', () => {
  it('gives the page no file, window, cookie, storage, location or media capability', () => {
    expect(WEBVIEW_SECURITY_PROPS).toMatchObject({
      javaScriptEnabled: true,
      domStorageEnabled: false,
      allowFileAccess: false,
      allowFileAccessFromFileURLs: false,
      allowUniversalAccessFromFileURLs: false,
      mixedContentMode: 'never',
      javaScriptCanOpenWindowsAutomatically: false,
      setSupportMultipleWindows: false,
      thirdPartyCookiesEnabled: false,
      sharedCookiesEnabled: false,
      incognito: true,
      cacheEnabled: false,
      cacheMode: 'LOAD_NO_CACHE',
      geolocationEnabled: false,
      allowsLinkPreview: false,
      allowsInlineMediaPlayback: false,
      allowsFullscreenVideo: false,
      mediaPlaybackRequiresUserAction: true,
      saveFormDataDisabled: true,
      setBuiltInZoomControls: false,
      setDisplayZoomControls: false,
      scalesPageToFit: false,
      webviewDebuggingEnabled: false,
    });
  });

  it('omits the iOS-only dataDetectorTypes: a string value crashes the Android native codegen with SIGSEGV (Milestone 965 entry, fixed at 971)', () => {
    expect(Object.keys(WEBVIEW_SECURITY_PROPS)).not.toContain('dataDetectorTypes');
    expect((WEBVIEW_SECURITY_PROPS as Record<string, unknown>)['dataDetectorTypes']).toBeUndefined();
  });

  it('injects no script and offers no custom menu: the bundle talks through the interface the library installs', () => {
    expect(Object.keys(WEBVIEW_SECURITY_PROPS).filter(key => /injected|menuItems|onFileDownload|userAgent|applicationNameForUserAgent|allowingReadAccess/i.test(key))).toEqual([]);
  });

  it('opens the whitelist so the library never hands a refused URL to Linking; the request filter is the gate', () => {
    expect(WEBVIEW_SECURITY_PROPS.originWhitelist).toEqual(['*']);
  });

  it('loads inline html with the blank origin, so no file access or network origin is involved', () => {
    expect(editorSource('<p>x</p>')).toEqual({ html: '<p>x</p>', baseUrl: 'about:blank' });
    expect(WEBVIEW_ORIGIN).toBe('about:blank');
  });
});

describe('allowWebViewRequest', () => {
  it('allows only the blank document', () => {
    expect(allowWebViewRequest({ url: 'about:blank' })).toBe(true);
  });

  it('refuses every network URL, every scheme that could launch or inject, and anything malformed', () => {
    const refused = [
      'http://example.com/', 'https://example.com/x?y=1', 'HTTPS://EXAMPLE.COM', 'http://192.168.0.2:8080/', 'ws://example.com/', 'wss://example.com/', 'ftp://example.com/',
      'file:///android_asset/index.html', 'file:///data/data/app/files/x', 'content://com.android.providers.media/x', 'data:text/html,<script>alert(1)</script>',
      'javascript:alert(1)', 'JaVaScRiPt:void(0)', 'blob:https://example.com/uuid', 'intent://scan/#Intent;scheme=zxing;end', 'intent:#Intent;action=android.intent.action.VIEW;end',
      'market://details?id=com.example', 'mailto:a@example.com', 'tel:+15550100', 'sms:+15550100', 'dude-devtools://savesphere/x', 'about:srcdoc', 'about:blank#frag', 'about:blank?x', ' about:blank', 'about:blank ',
      'about:', '', '//example.com/', 'example.com', 'chrome://crash', 'view-source:https://example.com',
    ];
    expect(refused.filter(url => allowWebViewRequest({ url }))).toEqual([]);
    expect(allowWebViewRequest(null)).toBe(false);
    expect(allowWebViewRequest(undefined)).toBe(false);
    expect(allowWebViewRequest({} as { url: string })).toBe(false);
    expect(allowWebViewRequest({ url: 42 } as unknown as { url: string })).toBe(false);
  });
});

describe('webViewTextZoom', () => {
  it('follows the Android font scale, clamped, and ignores nonsense', () => {
    expect(webViewTextZoom(1)).toBe(100);
    expect(webViewTextZoom(1.3)).toBe(130);
    expect(webViewTextZoom(2.4)).toBe(200);
    expect(webViewTextZoom(0.5)).toBe(85);
    expect(webViewTextZoom(Number.NaN)).toBe(100);
    expect(webViewTextZoom(0)).toBe(100);
  });
});

describe('the bundled page the WebView loads', () => {
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(bundle)?.[1] ?? '';

  it('forbids every connection and every default source', () => {
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toMatch(/https?:|\*|unsafe-eval|unsafe-inline.*script-src/);
  });

  it('lets a picture load only from a data: or blob: URL (image bytes arrive over the bridge, never from the network)', () => {
    expect(/img-src ([^;]+)/.exec(csp)?.[1]).toBe('data: blob:');
  });

  it('allows scripts only by hash and no frame, object or worker source', () => {
    expect(csp).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(csp).not.toMatch(/frame-src|object-src|worker-src|child-src|media-src/);
    expect(csp.split(';').map(part => part.trim().split(' ')[0])).toEqual(['default-src', 'script-src', 'style-src', 'font-src', 'img-src', 'connect-src', 'form-action', 'base-uri']);
  });
});
