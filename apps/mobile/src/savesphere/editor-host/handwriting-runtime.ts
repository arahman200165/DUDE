import type { DeviceSettingsPort } from '../../state/workbench-model';
import { consentStoreOver, createHandwritingService, type HandwritingNative, type HandwritingService } from './handwriting';

/**
 * The one handwriting service of the app (Milestone 973): its consent is per device and is read once, so every note editor shares it. It exists only where the build has the ink module AND a
 * device-settings port to keep the owner's answer in; anywhere else it is null, nothing is prompted, and the Hub recognizes the ink.
 */
let cached: { readonly port: DeviceSettingsPort; readonly native: HandwritingNative; readonly service: HandwritingService } | null = null;

export function handwritingServiceFor(port: DeviceSettingsPort | undefined, native: HandwritingNative | null): HandwritingService | null {
  if (port === undefined || native === null) return null;
  if (cached === null || cached.port !== port) cached = { port, native, service: createHandwritingService({ native, store: consentStoreOver(port) }) };
  return cached.service;
}

/** Forgets the shared service (specs, and a context switch that rebinds the port). */
export function resetHandwritingService(): void { cached = null; }
