import { WEBVIEW_ORIGIN, WEBVIEW_SECURITY_PROPS, allowWebViewRequest, webViewTextZoom, type WebViewLoadRequest } from '../editor-host/security';

/**
 * The WebView security decision for the SaveSphere PDF viewer (32-SS4, Milestone 979, PD-225). It is the editor's lockdown, unchanged (`WEBVIEW_SECURITY_PROPS`: no file access of any kind,
 * `incognito`, no DOM storage, no cache, no injected script, `about:blank` as the only navigation) with ONE difference in behaviour, not in props: the page reads the PDF over a synthetic
 * `https://pdf-blob.invalid/doc.pdf` that the native `WebViewClient` wrapper (`dude-devtools-pdf`) answers, and answers every other http(s) request with an empty 403. The WebView therefore REPORTS
 * HTTP errors that are expected (a refused request, a 416 at the end of a file), and the editor's `onHttpError` (which makes the editor unavailable) must not be used: `pdfHttpErrorAction`
 * decides, and only a failure of the page document itself is a failure.
 */
export { WEBVIEW_ORIGIN as PDF_WEBVIEW_ORIGIN, WEBVIEW_SECURITY_PROPS as PDF_WEBVIEW_SECURITY_PROPS, allowWebViewRequest as allowPdfWebViewRequest, webViewTextZoom };
export type { WebViewLoadRequest };

export interface HttpErrorEvent {
  readonly url?: unknown;
  readonly statusCode?: unknown;
}

/** `ignore`: a request the lockdown refused or a range the file cannot satisfy, which the page handles itself. `failed`: the page document did not load. */
export function pdfHttpErrorAction(event: HttpErrorEvent | null | undefined): 'ignore' | 'failed' {
  return typeof event?.url === 'string' && event.url === WEBVIEW_ORIGIN ? 'failed' : 'ignore';
}

/** The WebView `source` for the bundled page text. */
export const pdfSource = (html: string): { readonly html: string; readonly baseUrl: string } => ({ html, baseUrl: WEBVIEW_ORIGIN });

/** The `nativeID` the screen sets on the WebView and `attachBlobServer` finds it by. */
export const PDF_WEBVIEW_NATIVE_ID = 'savesphere-pdf-webview';
