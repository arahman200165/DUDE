import { requireOptionalNativeModule } from 'expo-modules-core';

/**
 * The adapter for the Android PDF module (`dude-devtools-pdf`, 32-SS4, Milestone 979, PD-225): the one place that names the native module, so the screen and the controller stay free of it and a
 * unit test can stand in for it. Without the module (Expo Go, a build made before it existed) `pdfNative()` is null and the screen says the viewer is not in this build.
 */
interface NativePdfModule {
  fileSize(path: string): Promise<number>;
  attachBlobServer(nativeId: string, path: string): Promise<boolean>;
  detachBlobServer(nativeId: string): Promise<boolean>;
}

export interface PdfNative {
  /** The size in bytes of a file inside the app's private files directory (the native side refuses any other path). */
  fileSize(path: string): Promise<number>;
  /** Makes the WebView with this `nativeID` answer `https://pdf-blob.invalid/doc.pdf` with ranges of this file, and every other http(s) request with 403. */
  attach(nativeId: string, path: string): Promise<void>;
  /** Gives the original client back. Swallows a failure: the WebView is already gone. */
  detach(nativeId: string): Promise<void>;
}

const MODULE = 'DudeDevToolsPdf';
let cached: NativePdfModule | null | undefined;

const moduleOrNull = (): NativePdfModule | null => {
  if (cached === undefined) {
    try { cached = requireOptionalNativeModule<NativePdfModule>(MODULE); } catch { cached = null; }
  }
  return cached;
};

export function pdfNative(): PdfNative | null {
  const module = moduleOrNull();
  if (module === null || typeof module.attachBlobServer !== 'function') return null;
  return {
    fileSize: path => module.fileSize(path),
    attach: async (nativeId, path) => { await module.attachBlobServer(nativeId, path); },
    detach: async nativeId => { try { await module.detachBlobServer(nativeId); } catch { /* the WebView is already gone */ } },
  };
}
