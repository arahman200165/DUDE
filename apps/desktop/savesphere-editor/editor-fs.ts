import { promises as fs, watch as nodeWatch } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { EDITOR_MARKER_NAME, EDITOR_WRITE_TEMP_NAME, EditorFsError } from './editor-ports';
import type { EditorEntryKind, EditorFs, EditorFsErrorCode, EditorMarker, EditorStat, EditorWatchHandle } from './editor-ports';
import { isEditorFileName, isEditorSessionId } from './editor-paths';

/**
 * The node implementation of `EditorFs` (32-SS3, Milestone 921, PD-196) over ONE DUDE-DevTools-owned root (`<temp>/DUDE/savesphere-editor-sessions`, chosen by the caller, never a user folder and never a folder
 * the user granted). Every verb takes a session id and a plain file name; the absolute path is derived here, checked to be inside the root, and the session folder must be a real directory (a link or
 * junction refuses the access). The delete verb is `removeSession` and nothing else: it needs the marker file this module wrote, unlinks only what the marker lists (and the marker), never recurses and
 * leaves anything it did not create.
 */

export const EDITOR_MARKER_MAX_BYTES = 64 * 1024;
export const EDITOR_MARKER_FILES_MAX = 64;

export function classifyEditorError(error: unknown): EditorFsErrorCode {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (error instanceof EditorFsError) return error.code;
  if (code === 'EEXIST') return 'exists';
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
  if (code === 'EBUSY' || code === 'EAGAIN' || code === 'ETXTBSY') return 'locked';
  if (code === 'EPERM' || code === 'EACCES' || code === 'EROFS') return 'denied';
  return 'failed';
}
const fail = (error: unknown): never => { throw error instanceof EditorFsError ? error : new EditorFsError(classifyEditorError(error)); };

function kindOf(info: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): EditorEntryKind {
  if (info.isSymbolicLink()) return 'link';
  if (info.isDirectory()) return 'dir';
  return info.isFile() ? 'file' : 'other';
}

/** A marker read from disk, or null when it is not exactly what this module writes (so a planted or damaged one grants nothing). */
export function parseEditorMarker(text: string): EditorMarker | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  if (Object.keys(o).some((k) => !['v', 'createdAt', 'files'].includes(k)) || o['v'] !== 1) return null;
  if (typeof o['createdAt'] !== 'number' || !Number.isFinite(o['createdAt']) || o['createdAt'] <= 0) return null;
  const files = o['files'];
  if (!Array.isArray(files) || files.length > EDITOR_MARKER_FILES_MAX || !files.every(isEditorFileName)) return null;
  return { v: 1, createdAt: o['createdAt'], files: [...new Set(files as string[])] };
}

export function createNodeEditorFs(root: string): EditorFs & { absolute(sid: string, fileName: string): string } {
  const rootAbs = resolve(root);
  const inside = (path: string): boolean => path.startsWith(rootAbs + sep);

  function dirOf(sid: string): string {
    if (!isEditorSessionId(sid)) throw new EditorFsError('refused');
    const dir = resolve(join(rootAbs, sid));
    if (!inside(dir)) throw new EditorFsError('refused');
    return dir;
  }
  function fileOf(sid: string, name: string): string {
    if (!isEditorFileName(name)) throw new EditorFsError('refused');
    const path = resolve(join(dirOf(sid), name));
    if (!inside(path)) throw new EditorFsError('refused');
    return path;
  }
  /** The marker and the write temp belong to this module: a caller never names them. */
  const reserved = (name: string): boolean => name === EDITOR_MARKER_NAME || name === EDITOR_WRITE_TEMP_NAME;
  /** The session folder must exist and be a real directory (not a link). */
  async function realDir(sid: string): Promise<string> {
    const dir = dirOf(sid);
    let info;
    try { info = await fs.lstat(dir); } catch (error) { return fail(error); }
    if (!info.isDirectory()) throw new EditorFsError('refused');
    return dir;
  }
  async function readMarker(dir: string): Promise<EditorMarker | null> {
    try {
      const path = join(dir, EDITOR_MARKER_NAME);
      const info = await fs.lstat(path);
      if (!info.isFile() || info.size > EDITOR_MARKER_MAX_BYTES) return null;
      return parseEditorMarker(await fs.readFile(path, 'utf8'));
    } catch { return null; }
  }
  async function writeMarker(dir: string, marker: EditorMarker): Promise<void> {
    const temp = join(dir, EDITOR_WRITE_TEMP_NAME);
    await fs.writeFile(temp, JSON.stringify(marker), { flag: 'w' });
    await fs.rename(temp, join(dir, EDITOR_MARKER_NAME));
  }
  async function record(dir: string, name: string): Promise<void> {
    const marker = await readMarker(dir);
    if (marker === null) throw new EditorFsError('refused');
    if (marker.files.includes(name)) return;
    if (marker.files.length >= EDITOR_MARKER_FILES_MAX) throw new EditorFsError('refused');
    await writeMarker(dir, { ...marker, files: [...marker.files, name] });
  }

  return {
    absolute: (sid, fileName) => fileOf(sid, fileName),

    async createSession(sid, createdAt) {
      try {
        const dir = dirOf(sid);
        await fs.mkdir(rootAbs, { recursive: true });
        const rootInfo = await fs.lstat(rootAbs);
        if (!rootInfo.isDirectory()) throw new EditorFsError('refused');
        await fs.mkdir(dir); // not recursive: an existing folder is `exists`
        await writeMarker(dir, { v: 1, createdAt, files: [] });
      } catch (error) { fail(error); }
    },

    async writeAtomic(sid, fileName, data) {
      let handle: fs.FileHandle | undefined;
      try {
        if (reserved(fileName)) throw new EditorFsError('refused');
        const dir = await realDir(sid);
        const target = fileOf(sid, fileName);
        await record(dir, fileName);
        const temp = join(dir, EDITOR_WRITE_TEMP_NAME);
        handle = await fs.open(temp, 'w');
        await handle.write(data);
        await handle.sync();
        await handle.close();
        handle = undefined;
        await fs.rename(temp, target);
      } catch (error) { fail(error); } finally { await handle?.close().catch(() => undefined); }
    },

    async writeNew(sid, fileName, data) {
      let handle: fs.FileHandle | undefined;
      try {
        if (reserved(fileName)) throw new EditorFsError('refused');
        const dir = await realDir(sid);
        const target = fileOf(sid, fileName);
        await record(dir, fileName);
        handle = await fs.open(target, 'wx');
        await handle.write(data);
        await handle.sync();
      } catch (error) { fail(error); } finally { await handle?.close().catch(() => undefined); }
    },

    async stat(sid, fileName): Promise<EditorStat | null> {
      try {
        const info = await fs.lstat(fileOf(sid, fileName));
        return { kind: kindOf(info), size: info.isDirectory() ? 0 : info.size, mtimeMs: Math.trunc(info.mtimeMs) };
      } catch (error) {
        if (classifyEditorError(error) === 'missing') return null;
        return fail(error);
      }
    },

    async read(sid, fileName, maxBytes) {
      let handle: fs.FileHandle | undefined;
      try {
        await realDir(sid);
        handle = await fs.open(fileOf(sid, fileName), 'r');
        const info = await handle.stat();
        if (!info.isFile()) throw new EditorFsError('refused');
        if (info.size > maxBytes) return null;
        const buffer = Buffer.allocUnsafe(info.size + 1);
        let total = 0;
        for (;;) {
          const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > maxBytes) return null; // grew while it was read: the caller looks again later
          if (total === buffer.length) break;
        }
        return new Uint8Array(buffer.buffer, buffer.byteOffset, total);
      } catch (error) { return fail(error); } finally { await handle?.close().catch(() => undefined); }
    },

    watch(sid, onName, onError): EditorWatchHandle | null {
      let dir: string;
      try { dir = dirOf(sid); } catch { return null; }
      try {
        const watcher = nodeWatch(dir, { persistent: false }, (_event, filename) => onName(filename === null || filename === undefined || String(filename).length === 0 ? null : String(filename)));
        watcher.on('error', () => { try { watcher.close(); } catch { /* already closed */ } onError(); });
        return { close: (): void => { try { watcher.close(); } catch { /* already closed */ } } };
      } catch { return null; }
    },

    async listSessions() {
      let names: string[];
      try {
        const rootInfo = await fs.lstat(rootAbs);
        if (!rootInfo.isDirectory()) return [];
        names = await fs.readdir(rootAbs);
      } catch { return []; }
      const out: Array<{ sid: string; marker: EditorMarker | null }> = [];
      for (const name of names) {
        if (!isEditorSessionId(name)) continue;
        const dir = join(rootAbs, name);
        try {
          const info = await fs.lstat(dir);
          if (!info.isDirectory()) continue;
        } catch { continue; }
        out.push({ sid: name, marker: await readMarker(dir) });
      }
      return out;
    },

    async removeSession(sid) {
      let dir: string;
      try { dir = await realDir(sid); } catch (error) { return classifyEditorError(error) === 'missing' ? 'missing' : 'refused'; }
      const marker = await readMarker(dir);
      if (marker === null) return 'refused';
      for (const name of [...marker.files, EDITOR_WRITE_TEMP_NAME]) {
        if (!isEditorFileName(name)) continue;
        const path = join(dir, name);
        try {
          const info = await fs.lstat(path);
          if (info.isFile()) await fs.unlink(path); // a regular file main created; a folder or link of that name is left alone
        } catch { /* missing or busy: the residue check below decides */ }
      }
      let remaining: string[];
      try { remaining = await fs.readdir(dir); } catch { return 'missing'; }
      if (remaining.some((n) => n !== EDITOR_MARKER_NAME)) return 'residue';
      try {
        await fs.unlink(join(dir, EDITOR_MARKER_NAME));
        await fs.rmdir(dir); // not recursive: it fails if anything appeared
        return 'removed';
      } catch (error) {
        if (classifyEditorError(error) === 'missing') return 'removed';
        return 'residue';
      }
    },
  };
}

