import type { NoteAttachKind, PickOutcome } from './model';
import { pickerTypes } from './model';

/**
 * The pickers of "Add image" and "Add file" (32-SS4, Milestone 972). Both are the Storage Access Framework document picker through `expo-document-picker`, which the capture screen already uses:
 * no storage, media or other permission is asked and none is added. The picker copies the one chosen file into the app cache (`copyToCacheDirectory: true`), which is the only place the native
 * streaming upload may read from (it refuses a `content:` URI). The modules load lazily, so a host without them answers `unavailable` instead of crashing.
 */
export async function pickNoteFile(kind: NoteAttachKind): Promise<PickOutcome> {
  try {
    const picker = await import('expo-document-picker');
    const result = await picker.getDocumentAsync({ type: [...pickerTypes(kind)], multiple: false, copyToCacheDirectory: true });
    if (result.canceled) return { status: 'cancelled' };
    const asset = result.assets[0];
    if (asset === undefined || !asset.uri.startsWith('file://')) return { status: 'unavailable' };
    return { status: 'picked', file: { uri: asset.uri, name: asset.name ?? '', mime: asset.mimeType ?? '', size: typeof asset.size === 'number' ? asset.size : null } };
  } catch { return { status: 'unavailable' }; }
}

/** The first `length` bytes of a cache copy (an image's header, checked before anything is uploaded). */
export async function readFileHead(uri: string, length: number): Promise<Uint8Array> {
  const system = await import('expo-file-system');
  const handle = new system.File(uri).open(system.FileMode.ReadOnly);
  try { return handle.readBytes(length); } finally { handle.close(); }
}

/** Removes the picker's cache copy once the upload is done (or refused). Best effort; the OS clears the cache anyway. */
export async function discardPickedCopy(uri: string): Promise<void> {
  try {
    const system = await import('expo-file-system');
    if (!uri.startsWith(system.Paths.cache.uri)) return;
    const copy = new system.File(uri);
    if (copy.exists) copy.delete();
  } catch { /* left to the OS */ }
}
