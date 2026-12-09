import { constants, createReadStream, promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';

/**
 * The only file-system access of watched-folder capture (32-SS3, Milestone 910, PD-194): READ VERBS ONLY. A source file is never moved, renamed, written, truncated or deleted by
 * capture; this facade has no verb that could, and `capture-fs.spec.ts` asserts both the verb list and that this file (and the engine) contain no mutating call. Links are never
 * followed: `readdir` and `lstat` report a link as a link, and nothing here opens through one on purpose.
 */

export type CaptureEntryKind = 'file' | 'dir' | 'link' | 'other';
export interface CaptureDirEntry { readonly name: string; readonly kind: CaptureEntryKind }
export interface CaptureStat { readonly size: number; /** Whole milliseconds. */ readonly mtimeMs: number; readonly kind: CaptureEntryKind }

/** Why a read failed, as a closed code: a file another program holds exclusively is `locked`, one that vanished is `missing`. */
export type CaptureReadErrorCode = 'locked' | 'missing' | 'unreadable';
export class CaptureReadError extends Error {
  constructor(readonly code: CaptureReadErrorCode) { super(code); this.name = 'CaptureReadError'; }
}

export interface CaptureFs {
  /** The entries of a directory (a link is reported as `link`, never resolved). Throws `CaptureReadError`. */
  readdir(dir: string): Promise<CaptureDirEntry[]>;
  /** `lstat`: null when the path does not exist. */
  lstat(path: string): Promise<CaptureStat | null>;
  /** The whole file, or null when it is larger than `maxBytes` (nothing is read past the bound). Throws `CaptureReadError`. */
  readFile(path: string, maxBytes: number): Promise<Buffer | null>;
  /** SHA-256 and byte count of the file, streamed. Throws `CaptureReadError`. */
  hashFile(path: string): Promise<{ sha256: string; size: number }>;
}

/** The names of the verbs: the read-only assertion compares the facade's keys with this list. */
export const CAPTURE_FS_VERBS = ['readdir', 'lstat', 'readFile', 'hashFile'] as const;

export function classifyReadError(error: unknown): CaptureReadErrorCode {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ETXTBSY' || code === 'EAGAIN') return 'locked';
  return 'unreadable';
}
const fail = (error: unknown): never => { throw error instanceof CaptureReadError ? error : new CaptureReadError(classifyReadError(error)); };

function kindOf(info: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): CaptureEntryKind {
  if (info.isSymbolicLink()) return 'link';
  if (info.isDirectory()) return 'dir';
  return info.isFile() ? 'file' : 'other';
}

export function createNodeCaptureFs(): CaptureFs {
  return {
    async readdir(dir) {
      try { return (await fs.readdir(dir, { withFileTypes: true })).map((entry) => ({ name: entry.name, kind: kindOf(entry) })); } catch (error) { return fail(error); }
    },
    async lstat(path) {
      try {
        const info = await fs.lstat(path);
        return { size: info.isDirectory() ? 0 : info.size, mtimeMs: Math.trunc(info.mtimeMs), kind: kindOf(info) };
      } catch (error) {
        if (classifyReadError(error) === 'missing') return null;
        return fail(error);
      }
    },
    async readFile(path, maxBytes) {
      let handle: fs.FileHandle | undefined;
      try {
        handle = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const info = await handle.stat();
        if (!info.isFile()) throw new CaptureReadError('unreadable');
        if (info.size > maxBytes) return null;
        const buffer = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < info.size) {
          const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        return offset === info.size ? buffer : buffer.subarray(0, offset);
      } catch (error) { return fail(error); } finally { await handle?.close().catch(() => undefined); }
    },
    async hashFile(path) {
      try {
        const hash = createHash('sha256');
        let size = 0;
        await new Promise<void>((resolve, reject) => {
          const input = createReadStream(path, { flags: 'r', highWaterMark: 1024 * 1024 });
          input.on('data', (chunk) => { size += (chunk as Buffer).length; hash.update(chunk as Buffer); });
          input.on('error', reject);
          input.on('end', () => resolve());
        });
        return { sha256: hash.digest('hex'), size };
      } catch (error) { return fail(error); }
    },
  };
}
