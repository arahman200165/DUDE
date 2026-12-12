import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PdfJsModule } from '@dude-devtools/savesphere-pdf/viewer';
import { createPdfHost, readyFrame, type PdfHost } from './pdf-host.js';

interface ReactNativeWebViewBridge {
  postMessage(message: string): void;
}

declare global {
  interface Window {
    ReactNativeWebView?: ReactNativeWebViewBridge;
    /** Exposed so a Node proof and the Android instrumentation can drive the host. */
    saveSpherePdfHost?: PdfHost;
  }
}

/** The pdf.js worker as text, inlined by the build (`build-pdf-webview.mjs`: the legacy worker made classic). */
declare const __PDF_WORKER__: string;

/**
 * The PDF WebView entry (32-SS4, Milestone 979, PD-225). It mounts the PDF host on `#viewer`, posts `ready` and feeds every `message` event to the host. React Native WebView delivers frames on
 * `document` on Android and on `window` elsewhere, so it listens on both. The pdf.js worker is a CLASSIC blob worker: a module worker from a `blob:` URL fails under the `about:blank` origin.
 */
const element = document.getElementById('viewer');
if (element) {
  const post = (frame: string): void => window.ReactNativeWebView?.postMessage(frame);
  const host = createPdfHost({
    element,
    post,
    pdfjs: pdfjs as unknown as PdfJsModule,
    createWorker: () => new Worker(URL.createObjectURL(new Blob([__PDF_WORKER__], { type: 'text/javascript' }))),
  });
  window.saveSpherePdfHost = host;
  const onMessage = (event: Event): void => host.receive((event as MessageEvent).data);
  window.addEventListener('message', onMessage);
  document.addEventListener('message', onMessage);
  post(readyFrame());
}
