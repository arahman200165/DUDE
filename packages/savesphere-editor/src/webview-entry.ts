import { createBridgeInkRecognizer } from './bridge-recognizer.js';
import { createEditorHost, readyFrame, type EditorHost } from './editor-host.js';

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
  // Handwriting recognition (Milestone 973, PD-224): ML Kit lives in native code, so the engine is a pair of bridge messages. Native decides whether it can recognize (consent, model); the page
  // only sees the availability words. A changed status (the owner accepted, the model arrived) rescans the open note's ink containers.
  const recognizer = createBridgeInkRecognizer({ post });
  const host: EditorHost = createEditorHost({
    element, post, nativeImages: true,
    inkRecognition: { recognizer },
    onRecognizerMessage: message => recognizer.receive(message),
  });
  recognizer.onStatusChange(state => { if (state === 'ready') host.inkRecognition()?.rescan(); });
  window.saveSphereHost = host;
  const onMessage = (event: Event): void => host.receive((event as MessageEvent).data);
  window.addEventListener('message', onMessage);
  document.addEventListener('message', onMessage);
  post(readyFrame());
}
