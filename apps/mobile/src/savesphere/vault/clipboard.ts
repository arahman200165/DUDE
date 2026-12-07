import { readClipboard, writeClipboard } from '../../kit/feedback';
import type { VaultClipboard, VaultTimers } from './controller';

/** The production clipboard (expo-clipboard through the kit's lazy adapter): a failed read is `null`, so nothing is cleared that cannot be verified. */
export const expoVaultClipboard: VaultClipboard = { write: writeClipboard, read: readClipboard };

export const globalVaultTimers: VaultTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};
