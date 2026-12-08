import type { QuickCaptureApi } from './quick-capture-contract';
import { mountQuickCapture } from './quick-capture-view';

/**
 * Bootstrap of the quick-capture page (32-SS3, Milestone 901, PD-188), built by `scripts/build-quick-capture.mjs` into `dist/electron/quick-capture/quick-capture.js`. It runs in the
 * sandboxed page with no Node and no `ipcRenderer`; everything it can do is `window.quickCapture` (`quick-capture-preload.ts`). The behaviour lives in `quick-capture-view.ts`.
 */
declare global { interface Window { quickCapture: QuickCaptureApi } }

mountQuickCapture(document, window.quickCapture);
