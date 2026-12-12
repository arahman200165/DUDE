import { requireOptionalNativeModule } from 'expo-modules-core';
import { SCAN_PAGE_LIMIT, availabilityOf, parseScanAnswer, type ScanAnswer, type ScanAvailability } from './model';

/**
 * The adapter for the Android scanner module (`dude-devtools-scanner`, 32-SS4, Milestone 981, PD-228): the one place that names the native module, so the screens and the planners stay free of
 * it and a unit test can stand in for it. Without the module (Expo Go, a test renderer, a build made before it existed) `scannerNative()` is null and no scan button shows.
 */
interface NativeScannerModule {
  availability(): Promise<unknown>;
  scan(pageLimit: number): Promise<unknown>;
  discardScan(scanId: string): Promise<unknown>;
}

export interface ScannerNative {
  /** Whether a scan can start (Google Play services present and current). Never rejects: an error is `unavailable`. */
  availability(): Promise<ScanAvailability>;
  /** Opens Google's scanner and answers with private copies of the pages and the PDF. Never rejects: an error is an `unavailable` answer. */
  scan(): Promise<ScanAnswer>;
  /** Deletes the private copies of one scan. Best effort. */
  discard(scanId: string): Promise<void>;
}

const MODULE = 'DudeDevToolsScanner';
let cached: NativeScannerModule | null | undefined;

const moduleOrNull = (): NativeScannerModule | null => {
  if (cached === undefined) {
    try { cached = requireOptionalNativeModule<NativeScannerModule>(MODULE); } catch { cached = null; }
  }
  return cached;
};

export function scannerNative(): ScannerNative | null {
  const module = moduleOrNull();
  if (module === null || typeof module.scan !== 'function' || typeof module.availability !== 'function') return null;
  return {
    availability: async () => { try { return availabilityOf(await module.availability()); } catch { return availabilityOf(null); } },
    scan: async () => {
      try { return parseScanAnswer(await module.scan(SCAN_PAGE_LIMIT)); } catch { return { status: 'unavailable', reason: 'scanner-failed', scanId: null, pages: [], pdf: null }; }
    },
    discard: async scanId => { try { await module.discardScan(scanId); } catch { /* the sweep removes it later */ } },
  };
}

let availabilityOnce: Promise<ScanAvailability> | null = null;
/** The availability, asked once per process (Play services do not appear or vanish while the app runs, and every scan entry point shares the answer). */
export function scanAvailability(): Promise<ScanAvailability> {
  availabilityOnce ??= (() => {
    const native = scannerNative();
    return native === null ? Promise.resolve<ScanAvailability>({ state: 'no-module' }) : native.availability();
  })();
  return availabilityOnce;
}
