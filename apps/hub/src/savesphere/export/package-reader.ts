import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { TAR_BLOCK, parseTarHeader, tarPadding } from '@dude-devtools/savesphere';

/**
 * Reads an export package (`.tar.gz`) as a stream of entries, one at a time and without holding a whole file (Milestone 885; the importer of 886 builds on it).
 * Only regular files are accepted; a symlink, a directory, a PAX or GNU extension header or any other typeflag, a bad checksum and a truncated archive are
 * errors (`PackageFormatError`). Each entry's `body` MUST be consumed (or ignored: the reader skips what is left) before asking for the next entry.
 */
export class PackageFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackageFormatError';
  }
}

export interface PackageEntry {
  path: string;
  size: number;
  body: AsyncIterable<Uint8Array>;
}

class ByteReader {
  private chunk: Buffer = Buffer.alloc(0);
  private offset = 0;
  private ended = false;
  constructor(private readonly source: AsyncIterator<Buffer>) {}

  private async fill(): Promise<boolean> {
    if (this.offset < this.chunk.length) return true;
    if (this.ended) return false;
    const next = await this.source.next();
    if (next.done === true) { this.ended = true; return false; }
    this.chunk = next.value;
    this.offset = 0;
    return this.chunk.length > 0 ? true : this.fill();
  }

  /** Exactly `n` bytes, or null when the stream ended before the first byte; a partial read is a truncated archive. */
  async take(n: number): Promise<Buffer | null> {
    const parts: Buffer[] = [];
    let got = 0;
    while (got < n) {
      if (!(await this.fill())) {
        if (got === 0) return null;
        throw new PackageFormatError('The package is truncated.');
      }
      const piece = this.chunk.subarray(this.offset, Math.min(this.chunk.length, this.offset + (n - got)));
      this.offset += piece.length;
      got += piece.length;
      parts.push(piece);
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  async *stream(n: number, onChunk: (length: number) => void): AsyncGenerator<Buffer> {
    let left = n;
    while (left > 0) {
      if (!(await this.fill())) throw new PackageFormatError('The package is truncated.');
      const piece = this.chunk.subarray(this.offset, Math.min(this.chunk.length, this.offset + left));
      this.offset += piece.length;
      left -= piece.length;
      onChunk(piece.length);
      yield piece;
    }
  }
}

/** Entries of the package at `file` (or of the stream `open` returns: the importer reads an uploaded package from the blob store), in order. */
export async function* readPackage(file: string | (() => Readable)): AsyncGenerator<PackageEntry> {
  const gunzip = createGunzip();
  const source = typeof file === 'string' ? createReadStream(file, { highWaterMark: 256 * 1024 }) : file();
  source.on('error', (error) => gunzip.destroy(error));
  source.pipe(gunzip);
  const reader = new ByteReader(gunzip[Symbol.asyncIterator]() as AsyncIterator<Buffer>);
  try {
    for (;;) {
      const block = await reader.take(TAR_BLOCK);
      if (block === null) throw new PackageFormatError('The package has no end marker.');
      let header;
      try { header = parseTarHeader(new Uint8Array(block.buffer, block.byteOffset, block.byteLength)); } catch (error) { throw new PackageFormatError((error as Error).message); }
      if (header === null) return;
      if (header.typeflag !== '0' && header.typeflag !== '\0') throw new PackageFormatError('The package holds something that is not a regular file.');
      let consumed = 0;
      const body = reader.stream(header.size, (length) => { consumed += length; });
      yield { path: header.path, size: header.size, body };
      // The consumer may have stopped early: skip the rest of this entry, then its padding.
      for await (const piece of reader.stream(header.size - consumed, () => undefined)) void piece;
      const pad = tarPadding(header.size);
      if (pad > 0 && (await reader.take(pad)) === null) throw new PackageFormatError('The package is truncated.');
    }
  } finally {
    source.destroy();
    gunzip.destroy();
  }
}

/** Reads every entry whole into memory (specs and small packages; an importer streams instead). */
export async function readPackageToMap(file: string, maxEntryBytes = 64 * 1024 * 1024): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for await (const entry of readPackage(file)) {
    if (entry.size > maxEntryBytes) throw new PackageFormatError('An entry is too large to read whole.');
    const parts: Buffer[] = [];
    for await (const chunk of entry.body) parts.push(Buffer.from(chunk));
    if (files.has(entry.path)) throw new PackageFormatError('The package holds a path twice.');
    files.set(entry.path, Buffer.concat(parts));
  }
  return files;
}
