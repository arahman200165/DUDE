import { uuidv7 } from '@dude-devtools/persistence/ids/uuidv7';
import { androidRandomBytes, sha256OfSmallFile } from '../../hub/native';
import { expoCaptureFs } from './fs';
import { createCaptureQueueStore, type CaptureQueueStore } from './store';

let store: CaptureQueueStore | null = null;

/**
 * The production capture queue: `<document>/savesphere-capture` (the SAME directory the Kotlin share intake and the Milestone 903 upload worker use), UUIDv7 keys from the native
 * CSPRNG, whole-file SHA-256 computed natively for a staged file of at most 32 MiB. One instance per process (it remembers the keys it is creating, which the sweep must not touch).
 */
export function getCaptureQueueStore(): CaptureQueueStore {
  store ??= createCaptureQueueStore({
    fs: expoCaptureFs(),
    now: Date.now,
    newKey: () => uuidv7(androidRandomBytes, Date.now),
    hashFile: sha256OfSmallFile,
  });
  return store;
}
