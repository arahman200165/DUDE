import { createEditorHost, readyFrame } from './editor-host.js';

interface ReactNativeWebViewBridge {
  postMessage(message: string): void;
}

declare global {
  interface Window {
    ReactNativeWebView?: ReactNativeWebViewBridge;
    /** Exposed so the Node proof and the Android instrumentation can drive the host. */
    saveSphereHost?: ReturnType<typeof createEditorHost>;
  }
}

/**
 * The WebView entry (PD-173). It mounts the editor host on `#editor`, posts `ready` and feeds every `message` event to the
 * host. React Native WebView delivers `injectJavaScript`/`postMessage` frames on `document` on Android and on `window`
 * elsewhere, so it listens on both.
 */
const element = document.getElementById('editor');
if (element) {
  const post = (frame: string): void => window.ReactNativeWebView?.postMessage(frame);
  const host = createEditorHost({ element, post, nativeImages: true });
  window.saveSphereHost = host;
  const onMessage = (event: Event): void => host.receive((event as MessageEvent).data);
  window.addEventListener('message', onMessage);
  document.addEventListener('message', onMessage);
  post(readyFrame());
}
