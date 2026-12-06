import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';

/**
 * Where the replica keeps attachment bytes. The database holds only metadata (`blobs`); the bytes are content-addressed files, written to a
 * `.part` file in pieces (a `Range` download resumes from its size) and renamed into place only after the size and SHA-256 match, so a torn or
 * wrong download is never served. An in-memory implementation backs the specs.
 */
export interface ReplicaBlobStore {
  /** Bytes of a committed blob, or null when it is not stored. */
  size(sha256: string): number | null;
  /** Bytes already written for an unfinished download (0 when none). */
  partialSize(sha256: string): number;
  /** Appends the next piece of an unfinished download; `offset` must equal `partialSize`. */
  append(sha256: string, offset: number, bytes: Uint8Array): void;
  /** Verifies the unfinished download (size and SHA-256) and publishes it; throws and discards the partial when it does not match. */
  commit(sha256: string, expectedSize: number): void;
  discardPartial(sha256: string): void;
  /** `end` is inclusive; omitted reads to the end. */
  read(sha256: string, start?: number, end?: number): Uint8Array | null;
  delete(sha256: string): void;
}

const SHA_RE = /^[0-9a-f]{64}$/;
const checked = (sha256: string): string => {
  if (!SHA_RE.test(sha256)) throw new Error('A blob key is a lower-case SHA-256 hex digest.');
  return sha256;
};

export function createFsBlobStore(dir: string): ReplicaBlobStore {
  const finalPath = (sha: string): string => path.join(dir, checked(sha).slice(0, 2), sha);
  const partPath = (sha: string): string => `${finalPath(sha)}.part`;
  const sizeOf = (file: string): number | null => { try { return statSync(file).size; } catch { return null; } };
  return {
    size: (sha) => sizeOf(finalPath(sha)),
    partialSize: (sha) => sizeOf(partPath(sha)) ?? 0,
    append(sha, offset, bytes) {
      const file = partPath(sha);
      mkdirSync(path.dirname(file), { recursive: true });
      const have = sizeOf(file) ?? 0;
      if (have !== offset) throw new Error(`A blob piece must start at ${have}, not ${offset}.`);
      const fd = openSync(file, 'a');
      try { writeSync(fd, bytes); } finally { closeSync(fd); }
    },
    commit(sha, expectedSize) {
      const file = partPath(sha);
      const size = sizeOf(file);
      if (size !== expectedSize) { rmSync(file, { force: true }); throw new Error('The downloaded blob has the wrong size.'); }
      const hash = createHash('sha256');
      const fd = openSync(file, 'r');
      try {
        const chunk = Buffer.allocUnsafe(1024 * 1024);
        for (let read = readSync(fd, chunk, 0, chunk.length, null); read > 0; read = readSync(fd, chunk, 0, chunk.length, null)) hash.update(chunk.subarray(0, read));
      } finally { closeSync(fd); }
      if (hash.digest('hex') !== sha) { rmSync(file, { force: true }); throw new Error('The downloaded blob does not match its SHA-256.'); }
      renameSync(file, finalPath(sha));
    },
    discardPartial: (sha) => rmSync(partPath(sha), { force: true }),
    read(sha, start = 0, end) {
      const file = finalPath(sha);
      const size = sizeOf(file);
      if (size === null) return null;
      const last = Math.min(end ?? size - 1, size - 1);
      if (start > last) return new Uint8Array(0);
      const out = Buffer.allocUnsafe(last - start + 1);
      const fd = openSync(file, 'r');
      try { readSync(fd, out, 0, out.length, start); } finally { closeSync(fd); }
      return new Uint8Array(out.buffer, out.byteOffset, out.length);
    },
    delete(sha) {
      rmSync(finalPath(sha), { force: true });
      rmSync(partPath(sha), { force: true });
    },
  };
}

export function createMemoryBlobStore(): ReplicaBlobStore & { keys(): string[] } {
  const done = new Map<string, Uint8Array>();
  const parts = new Map<string, Uint8Array[]>();
  const partLength = (sha: string): number => (parts.get(sha) ?? []).reduce((n, p) => n + p.byteLength, 0);
  return {
    size: (sha) => done.get(checked(sha))?.byteLength ?? null,
    partialSize: (sha) => partLength(checked(sha)),
    append(sha, offset, bytes) {
      if (partLength(checked(sha)) !== offset) throw new Error('A blob piece must continue the partial download.');
      parts.set(sha, [...(parts.get(sha) ?? []), Uint8Array.from(bytes)]);
    },
    commit(sha, expectedSize) {
      const all = Buffer.concat(parts.get(sha) ?? []);
      parts.delete(sha);
      if (all.byteLength !== expectedSize) throw new Error('The downloaded blob has the wrong size.');
      if (createHash('sha256').update(all).digest('hex') !== sha) throw new Error('The downloaded blob does not match its SHA-256.');
      done.set(sha, new Uint8Array(all));
    },
    discardPartial: (sha) => { parts.delete(sha); },
    read(sha, start = 0, end) {
      const bytes = done.get(sha);
      return bytes === undefined ? null : bytes.slice(start, end === undefined ? undefined : end + 1);
    },
    delete(sha) { done.delete(sha); parts.delete(sha); },
    keys: () => [...done.keys()],
  };
}
