import { mirrorPathRefusal, conflictFileName } from '../savesphere-mirror/mirror-paths';
import { sanitizeSegment, shortIdOf } from '@dude-devtools/savesphere';

/**
 * Names of the external-editor round-trip (32-SS3, Milestone 921, PD-196). Pure. A session folder is named only by main (`newSessionId`, 16 lower-case hex digits); a file name is built here from the sanitized
 * title and the short item id and must still pass the mirror's path rules (one segment, no reserved names, nothing that ends in a dot or space). The renderer supplies an item id and a title, never a name.
 */
export const EDITOR_SESSION_ID = /^[0-9a-f]{16}$/;
export const EDITOR_FILE_TITLE_MAX = 60;

export const isEditorSessionId = (value: unknown): value is string => typeof value === 'string' && EDITOR_SESSION_ID.test(value);

/** A name that is one plain path segment main may create inside a session folder. */
export function isEditorFileName(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('/') && mirrorPathRefusal(value, { allowStateDir: true }) === null;
}

/** `Title [last 8 hex of the item id].md`, or `Note [id].md` when the sanitized title would not pass the path rules. */
export function editorFileName(title: string, itemId: string): string {
  const id = shortIdOf(itemId);
  const name = `${sanitizeSegment(title, EDITOR_FILE_TITLE_MAX)} [${id}].md`;
  return isEditorFileName(name) ? name : `Note [${id}].md`;
}

/** `<name> (conflict <device> <time>).md`, the mirror's own form (a later `attempt` adds a counter). */
export function editorConflictName(fileName: string, deviceLabel: string, at: Date, attempt = 1): string {
  return conflictFileName(fileName, deviceLabel, at, attempt);
}
