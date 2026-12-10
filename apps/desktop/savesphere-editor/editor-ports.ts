/**
 * The ports of the external-editor round-trip (32-SS3, Milestone 921, PD-196). The engine imports neither Electron nor `node:fs`; everything it touches is one of these, so the specs drive it over an
 * in-memory fake and `editor-fs.ts` / `editor-bridge.ts` are the only places a real file or the default application is reached.
 *
 * The facade never takes a path. Every verb names a SESSION (`sid`, 16 lower-case hex digits main generated) and ONE file name inside it; the implementation derives the absolute path under its own
 * DUDE-DevTools-owned root and refuses anything else (separators, `..`, reserved names, a link where a folder should be). There is no verb that reads or writes outside a session folder, and exactly one that
 * deletes: `removeSession`, which unlinks the files main itself created there (the marker lists them) and then the folder, never recursively.
 */

export type EditorFsErrorCode = 'exists' | 'missing' | 'locked' | 'denied' | 'refused' | 'failed';
export class EditorFsError extends Error {
  constructor(readonly code: EditorFsErrorCode) { super(code); this.name = 'EditorFsError'; }
}

export type EditorEntryKind = 'file' | 'dir' | 'link' | 'other';
export interface EditorStat { readonly kind: EditorEntryKind; readonly size: number; readonly mtimeMs: number }

/** The file a session folder carries to prove main made it (and to say which files main made there). */
export interface EditorMarker { readonly v: 1; readonly createdAt: number; readonly files: readonly string[] }
export const EDITOR_MARKER_NAME = '.dude-editor-session';
export const EDITOR_WRITE_TEMP_NAME = '.dude-write.tmp';

export interface EditorWatchHandle { close(): void }

export interface EditorFs {
  /** Creates the root when it is missing and a NEW session folder (never an existing one) with its marker. */
  createSession(sid: string, createdAt: number): Promise<void>;
  /** Replaces (or creates) `fileName` atomically: written beside it under a temp name and renamed over it. The name is recorded in the marker first. Only names main chose. */
  writeAtomic(sid: string, fileName: string, data: Uint8Array): Promise<void>;
  /** Creates a NEW file; throws `exists` instead of replacing. The name is recorded in the marker first. */
  writeNew(sid: string, fileName: string, data: Uint8Array): Promise<void>;
  /** `lstat` of one file of the session: null when missing; a link is reported as `link`, never followed. */
  stat(sid: string, fileName: string): Promise<EditorStat | null>;
  /** The whole file, or null when it is larger than `maxBytes` (nothing is read past the bound). */
  read(sid: string, fileName: string, maxBytes: number): Promise<Uint8Array | null>;
  /** Watches the session FOLDER (not the file's inode), so a save that writes a temp file and renames it over the original is seen. `onName` gets the changed name, or null on an overflow. */
  watch(sid: string, onName: (name: string | null) => void, onError: () => void): EditorWatchHandle | null;
  /** The sessions on disk (a folder under the root that is named like a session) with their marker, or null when it carries none or an unreadable one. */
  listSessions(): Promise<Array<{ readonly sid: string; readonly marker: EditorMarker | null }>>;
  /** THE one delete. Needs the marker; unlinks only the files it lists (plain names, regular files) and the marker, then removes the empty folder. Anything else in the folder is left (`residue`) with its marker. */
  removeSession(sid: string): Promise<'removed' | 'residue' | 'missing' | 'refused'>;
}
export const EDITOR_FS_VERBS = ['createSession', 'writeAtomic', 'writeNew', 'stat', 'read', 'watch', 'listSessions', 'removeSession'] as const;

/** Opens a session's copy in the default application: resolves to the empty string on success and an error text otherwise (`shell.openPath`). */
export type EditorOpener = (sid: string, fileName: string) => Promise<string>;
