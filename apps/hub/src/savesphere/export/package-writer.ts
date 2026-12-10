import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { TAR_BLOCK, tarEnd, tarHeader, tarPadding } from '@dude-devtools/savesphere';

/**
 * Streams the export package (`.tar.gz`, Milestone 885) to ONE file with bounded memory: every entry is a ustar header, its bytes (a buffer or a stream of
 * exactly the declared size) and padding, written through gzip with backpressure, so an original of any size costs one chunk of memory. The file is created
 * exclusively (`wx`, mode 0600). Nothing here knows what an export is; the service decides the entries.
 */
export interface PackagePart { bytes: number; sha256: string }

export interface PackageWriter {
  addBuffer(path: string, bytes: Uint8Array): Promise<PackagePart>;
  /** Streams `size` bytes: fewer or more is an error. Returns the SHA-256 of what was actually read, so the caller can compare it with what it expected. */
  addStream(path: string, size: number, chunks: AsyncIterable<Uint8Array>): Promise<PackagePart>;
  /** Writes the end marker, flushes and fsyncs. */
  finish(): Promise<void>;
  /** Stops and closes the file (the caller removes it). Safe after a failure. */
  abort(): Promise<void>;
}

export function createPackageWriter(file: string, mtimeSeconds: number): PackageWriter {
  const gzip = createGzip({ level: 6 });
  const out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  let failure: unknown;
  const done = pipeline(gzip, out).catch((error: unknown) => { failure = error; });

  async function write(chunk: Uint8Array): Promise<void> {
    if (failure !== undefined) throw failure;
    if (gzip.write(chunk)) return;
    await new Promise<void>((resolve) => {
      const drained = (): void => resolve();
      gzip.once('drain', drained);
      void done.then(() => { gzip.off('drain', drained); resolve(); });
    });
    if (failure !== undefined) throw failure;
  }

  async function entry(path: string, size: number, body: AsyncIterable<Uint8Array>): Promise<PackagePart> {
    await write(tarHeader(path, size, mtimeSeconds));
    const hash = createHash('sha256');
    let seen = 0;
    for await (const chunk of body) {
      seen += chunk.length;
      if (seen > size) throw new Error('export-entry-size-mismatch');
      hash.update(chunk);
      await write(chunk);
    }
    if (seen !== size) throw new Error('export-entry-size-mismatch');
    const pad = tarPadding(size);
    if (pad > 0) await write(new Uint8Array(pad));
    return { bytes: size, sha256: hash.digest('hex') };
  }

  return {
    addBuffer: (path, bytes) => entry(path, bytes.length, (async function* () { yield bytes; })()),
    addStream: (path, size, chunks) => entry(path, size, chunks),
    async finish() {
      await write(tarEnd());
      gzip.end();
      await done;
      if (failure !== undefined) throw failure;
      const handle = await open(file, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
    },
    async abort() {
      gzip.destroy();
      out.destroy();
      await done;
    },
  };
}

export { TAR_BLOCK };
