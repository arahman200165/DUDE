import { CAPTURE_FILES_MAX } from '@dude-devtools/savesphere/limits';
import { fileDraftOf } from './screen-model';
import type { CaptureFileDraft } from './store';

/**
 * The capture screen's pickers (32-SS3, Milestone 902 part C, PD-186). None needs a storage or media permission: files come from the Storage Access Framework document picker, photos from
 * the Android Photo Picker, and the camera is the system camera app launched through `expo-image-picker` (the app's `CAMERA` permission is already declared for the pairing scanner and is the
 * only one this asks for, at the moment the owner taps Take a photo). The native modules load lazily so a host without them reports `unavailable` instead of crashing. A picker returns a
 * `content:` or `file:` URI; the part A store copies the bytes into the capture queue (never through JavaScript), so nothing here reads a file.
 */
export type PickResult =
  | { readonly status: 'picked'; readonly files: readonly CaptureFileDraft[] }
  | { readonly status: 'cancelled' }
  | { readonly status: 'denied' }
  | { readonly status: 'unavailable' };

const toFiles = (assets: readonly import('./screen-model').PickerAsset[]): PickResult => {
  const files = assets.map((asset, index) => fileDraftOf(asset, index)).filter((file): file is CaptureFileDraft => file !== null);
  return files.length === 0 ? { status: 'cancelled' } : { status: 'picked', files };
};

/** Documents of any type, several at once. `copyToCacheDirectory: false` keeps the SAF `content:` URI so the queue is the only copy. */
export async function pickDocuments(): Promise<PickResult> {
  try {
    const picker = await import('expo-document-picker');
    const result = await picker.getDocumentAsync({ type: '*/*', multiple: true, copyToCacheDirectory: false });
    return result.canceled ? { status: 'cancelled' } : toFiles(result.assets);
  } catch { return { status: 'unavailable' }; }
}

/** Photos and videos from the Photo Picker (no permission). */
export async function pickPhotos(): Promise<PickResult> {
  try {
    const picker = await import('expo-image-picker');
    const result = await picker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], allowsEditing: false, allowsMultipleSelection: true, selectionLimit: CAPTURE_FILES_MAX, legacy: false, quality: 1 });
    return result.canceled ? { status: 'cancelled' } : toFiles(result.assets);
  } catch { return { status: 'unavailable' }; }
}

/** One photo from the system camera. Asks for the (already declared) camera permission first; a refusal is `denied`. */
export async function takePhoto(): Promise<PickResult> {
  try {
    const picker = await import('expo-image-picker');
    const permission = await picker.requestCameraPermissionsAsync();
    if (!permission.granted) return { status: 'denied' };
    const result = await picker.launchCameraAsync({ mediaTypes: ['images'], allowsEditing: false, quality: 1 });
    return result.canceled ? { status: 'cancelled' } : toFiles(result.assets);
  } catch { return { status: 'unavailable' }; }
}

/** Removes the app-cache copies a picker made (the camera and the Photo Picker write there) once the queue holds its own. Best effort; the OS clears the cache anyway. */
export async function clearPickerCopies(files: readonly CaptureFileDraft[]): Promise<void> {
  try {
    const system = await import('expo-file-system');
    for (const file of files) {
      if (!file.sourceUri.startsWith(system.Paths.cache.uri)) continue;
      try { const copy = new system.File(file.sourceUri); if (copy.exists) copy.delete(); } catch { /* left to the OS */ }
    }
  } catch { /* nothing to clear */ }
}
