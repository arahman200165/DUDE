/**
 * The WebView security decision for the SaveSphere editor (Milestone 881, PD-173, PD-174). The page is a single bundled HTML file with its own inline script and a CSP of
 * `default-src 'none'`, `connect-src 'none'`; it needs the network never and the file system never. So the WebView is given NO capability it could use to reach either, and
 * every navigation is refused. The values live here as one pure constant so a node spec can pin each of them; the component spreads it and adds only the source, the
 * handlers and `textZoom`.
 *
 * - The source is inline `html` with `baseUrl: 'about:blank'` (the bundled asset is read as text), so no file access of any kind is needed: `allowFileAccess` and both
 *   `allowFileAccess*FromFileURLs` stay false.
 * - `originWhitelist` is `['*']` on purpose. react-native-webview checks the whitelist BEFORE the app's own filter and, for an origin that does not match, calls
 *   `Linking.openURL` (so `https:` would open the browser and `intent:` could start another app from inside the page). A whitelist can only reroute, never block, so it is
 *   opened wide and `allowWebViewRequest` is the gate: it refuses everything but `about:blank`.
 * - `dataDetectorTypes` is deliberately ABSENT. It is an iOS-only prop (this app is Android-only), and the string `'none'` crashed the Android WebView with SIGSEGV: the native codegen of that prop
 *   (`RNCWebViewProps`, `convertRawProp<RNCWebViewDataDetectorTypesMaskWrapped>`) expects an array. Found by the Milestone 963 spike, recorded in the Milestone 965 entry of
 *   docs/delivery/PHASE32SS4_PLAN.md, fixed at Milestone 971; `security.spec.ts` asserts the key stays out.
 * - `incognito` keeps cookies and cache off disk; DOM storage is off (lib0 falls back to memory); no `injectedJavaScript`: the bundle posts through the
 *   `ReactNativeWebView` interface the library installs and receives with `postMessage`, so no shim is injected.
 */
export const WEBVIEW_ORIGIN = 'about:blank';

export const WEBVIEW_SECURITY_PROPS = {
  originWhitelist: ['*'] as string[],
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
  overScrollMode: 'never',
} as const;

export interface WebViewLoadRequest {
  readonly url: string;
}

/**
 * `onShouldStartLoadWithRequest`: the only navigation the editor page may make is to the blank document it is loaded into. Every other URL (`http:`, `https:`, `file:`, `content:`,
 * `data:`, `javascript:`, `intent:`, `market:`, a custom scheme, an empty or malformed string) is refused, and nothing is handed to the system.
 */
export function allowWebViewRequest(request: WebViewLoadRequest | null | undefined): boolean {
  return typeof request?.url === 'string' && request.url === WEBVIEW_ORIGIN;
}

/** Android's text zoom percentage for the system font scale (the WebView does not follow it by itself); clamped so a broken value cannot make the page unusable. */
export function webViewTextZoom(fontScale: number): number {
  if (!Number.isFinite(fontScale) || fontScale <= 0) return 100;
  return Math.min(200, Math.max(85, Math.round(fontScale * 100)));
}

/** The WebView `source` for the bundled page text. */
export const editorSource = (html: string): { readonly html: string; readonly baseUrl: string } => ({ html, baseUrl: WEBVIEW_ORIGIN });
