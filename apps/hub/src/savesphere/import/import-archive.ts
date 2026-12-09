import { Unzip, UnzipInflate } from 'fflate';

/**
 * The archive safety layer of the import framework (32-SS3, Milestone 912, PD-197, PD-200). An import archive is hostile input: this module reads a ZIP (or one plain export file) as a STREAM of entries, one at
 * a time, in the memory-limited parse worker, and enforces every cap while the bytes flow, so a bomb is stopped by what it actually produces and not by what its headers claim.
 *
 * - **Caps** (`ArchiveLimits`): decompressed bytes in total and per entry, the entry count, the path depth and length, and the compression ratio (checked once an entry has produced more than a floor
 *   of bytes, against its own compressed size when the archive says it and against the input consumed since the entry began when it does not).
 * - **Paths**: an absolute path, a drive path (`C:`), a UNC path (`\\server`, `//server`), a `..` segment (also with trailing dots or spaces, which Windows strips), a NUL or control character, a
 *   segment over 255 characters, a path over 1,024 and a repeated path are refused. Nothing here writes a file: the normalised path is only a name an importer reads.
 * - **Streaming**: the input is fed to `fflate`'s `Unzip` in 16 KiB slices (a deflate stream expands to at most about 1,032 times its input, so one slice can never produce more than about 16 MiB before the
 *   next check), entries are yielded as they are discovered, and an entry's body is a pull-based async iterable. An entry the importer does not read is drained and counted.
 * - **Refusal is a value**: every failure is an `ArchiveRefusedError` with a closed `reason`; nothing from the archive (a name, a path) is in its message.
 *
 * A ZIP whose input ends without a well-formed end-of-central-directory record (a stream cut short, even between two entries) is `malformed`: the check runs once the input is exhausted, from the last 64 KiB.
 *
 * Not supported, refused as `unsupported`: encrypted entries, compression methods other than stored and deflate, and a stored entry whose size is only in a trailing data descriptor (a stream cannot know
 * where it ends). Symbolic links carry no meaning here (their mode bits are in the central directory, which a stream never reads) and nothing is ever written to disk. `fflate` does not verify CRC-32; an importer
 * that needs integrity verifies its own content.
 */
export interface ArchiveLimits {
  /** Decompressed bytes over every entry. */
  maxTotalBytes: number;
  /** Decompressed bytes of one entry. */
  maxEntryBytes: number;
  /** Entries, directories included. */
  maxEntries: number;
  /** Segments in a path. */
  maxPathDepth: number;
  /** Characters in a path. */
  maxPathLength: number;
  /** Decompressed bytes per compressed byte, once an entry has produced `ratioFloorBytes`. */
  maxRatio: number;
  ratioFloorBytes: number;
}

const MiB = 1024 * 1024;

export const DEFAULT_ARCHIVE_LIMITS: Readonly<ArchiveLimits> = {
  maxTotalBytes: 4 * 1024 * MiB,
  maxEntryBytes: 2 * 1024 * MiB,
  maxEntries: 200_000,
  maxPathDepth: 32,
  maxPathLength: 1024,
  maxRatio: 250,
  ratioFloorBytes: 8 * MiB,
};

export const ARCHIVE_REFUSALS = ['too-large', 'entry-too-large', 'too-many-entries', 'too-deep', 'unsafe-path', 'duplicate-path', 'ratio', 'malformed', 'unsupported'] as const;
export type ArchiveRefusal = (typeof ARCHIVE_REFUSALS)[number];

const MESSAGES: Record<ArchiveRefusal, string> = {
  'too-large': 'The archive expands to more than the import limit.',
  'entry-too-large': 'A file in the archive is larger than the import limit.',
  'too-many-entries': 'The archive holds more files than the import limit.',
  'too-deep': 'The archive nests folders deeper than the import limit.',
  'unsafe-path': 'The archive holds a file with an unsafe path.',
  'duplicate-path': 'The archive holds the same path twice.',
  ratio: 'The archive compresses suspiciously well and was refused.',
  malformed: 'The archive is damaged or is not a ZIP file.',
  unsupported: 'The archive uses a ZIP feature the import does not support.',
};

export class ArchiveRefusedError extends Error {
  constructor(readonly reason: ArchiveRefusal) {
    super(MESSAGES[reason]);
    this.name = 'ArchiveRefusedError';
  }
}

const DRIVE = /^[A-Za-z]:/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const DOTS_AND_SPACES = /^[. ]+$/;
const SEGMENT_MAX = 255;

/**
 * The normalised path of a ZIP entry name (forward slashes, no leading or trailing slash), or a thrown `ArchiveRefusedError`. A directory entry (a name ending in a slash) is checked the same way and
 * returned without the slash.
 */
export function checkArchivePath(raw: string, limits: Pick<ArchiveLimits, 'maxPathDepth' | 'maxPathLength'>): string {
  if (raw.length === 0 || raw.length > limits.maxPathLength || CONTROL.test(raw)) throw new ArchiveRefusedError('unsafe-path');
  const slashed = raw.replace(/\\/g, '/');
  if (slashed.startsWith('/') || DRIVE.test(slashed)) throw new ArchiveRefusedError('unsafe-path');
  const segments = slashed.replace(/\/+$/, '').split('/');
  const kept: string[] = [];
  for (const segment of segments) {
    if (segment === '.' || segment.length === 0) continue;
    if (segment.length > SEGMENT_MAX || DOTS_AND_SPACES.test(segment)) throw new ArchiveRefusedError('unsafe-path');
    kept.push(segment);
  }
  if (kept.length === 0) throw new ArchiveRefusedError('unsafe-path');
  if (kept.length > limits.maxPathDepth) throw new ArchiveRefusedError('too-deep');
  return kept.join('/');
}

export interface ArchiveEntry {
  /** The normalised path (`a/b/c.txt`). */
  path: string;
  /** The body, once, in order. An entry the importer does not read is drained by the reader. */
  body(): AsyncIterable<Uint8Array>;
  /** The whole body (at most `maxBytes`, default 64 MiB), or an `entry-too-large` refusal. */
  bytes(maxBytes?: number): Promise<Buffer>;
  /** The body as UTF-8 text (BOM removed; at most `maxBytes`, default 64 MiB). */
  text(maxBytes?: number): Promise<string>;
}

export interface ImportArchive {
  /** `zip`, or `file` for a single plain export file presented as one entry. */
  kind: 'zip' | 'file';
  /** The entries in archive order. Iterate once. */
  entries(): AsyncGenerator<ArchiveEntry, void, undefined>;
}

const SLICE_BYTES = 16 * 1024;
/** The end-of-central-directory record is 22 bytes plus a comment of at most 65,535. */
const EOCD_SEARCH_BYTES = 22 + 65_535;
const DEFAULT_READ_MAX = 64 * MiB;

type Event = { t: 'file'; path: string } | { t: 'data'; chunk: Uint8Array } | { t: 'end' };

/** Whether `tail` (the last bytes of the input) ends with a well-formed end-of-central-directory record: a stream that was cut short does not. */
function endsWithDirectoryRecord(tail: Uint8Array): boolean {
  for (let at = tail.length - 22; at >= 0; at -= 1) {
    if (tail[at] === 0x50 && tail[at + 1] === 0x4b && tail[at + 2] === 0x05 && tail[at + 3] === 0x06) {
      const commentLength = tail[at + 20]! | (tail[at + 21]! << 8);
      if (at + 22 + commentLength === tail.length) return true;
    }
  }
  return false;
}

function isZipStart(head: Uint8Array): boolean {
  // Local file header, or an empty archive's end-of-central-directory record.
  return head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && ((head[2] === 3 && head[3] === 4) || (head[2] === 5 && head[3] === 6));
}

async function readWhole(entry: { body(): AsyncIterable<Uint8Array> }, maxBytes: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let total = 0;
  for await (const chunk of entry.body()) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new ArchiveRefusedError('entry-too-large');
    parts.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }
  return Buffer.concat(parts, total);
}

function makeEntry(path: string, body: () => AsyncIterable<Uint8Array>): ArchiveEntry {
  const entry: ArchiveEntry = {
    path,
    body,
    bytes: (maxBytes = DEFAULT_READ_MAX) => readWhole(entry, maxBytes),
    async text(maxBytes = DEFAULT_READ_MAX) {
      const bytes = await readWhole(entry, maxBytes);
      const text = bytes.toString('utf8');
      return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    },
  };
  return entry;
}

/** One plain (non-ZIP) export file as an archive of one entry, under the same byte caps. */
function plainArchive(first: Uint8Array[], rest: AsyncIterator<Uint8Array>, name: string, limits: ArchiveLimits): ImportArchive {
  return {
    kind: 'file',
    async *entries() {
      let path: string;
      try { path = checkArchivePath(name, limits); } catch { path = 'file'; }
      let total = 0;
      let consumed = false;
      const body = async function* (): AsyncGenerator<Uint8Array> {
        if (consumed) throw new Error('The entry body was already read.');
        consumed = true;
        const cap = Math.min(limits.maxEntryBytes, limits.maxTotalBytes);
        for (const chunk of first) {
          total += chunk.byteLength;
          if (total > cap) throw new ArchiveRefusedError(limits.maxEntryBytes <= limits.maxTotalBytes ? 'entry-too-large' : 'too-large');
          yield chunk;
        }
        for (;;) {
          const next = await rest.next();
          if (next.done === true) return;
          total += next.value.byteLength;
          if (total > cap) throw new ArchiveRefusedError(limits.maxEntryBytes <= limits.maxTotalBytes ? 'entry-too-large' : 'too-large');
          yield next.value;
        }
      };
      const entry = makeEntry(path, body);
      yield entry;
      if (!consumed) for await (const chunk of body()) void chunk;
    },
  };
}

function zipArchive(first: Uint8Array[], rest: AsyncIterator<Uint8Array>, limits: ArchiveLimits): ImportArchive {
  return {
    kind: 'zip',
    async *entries() {
      const queue: Event[] = [];
      const seen = new Set<string>();
      let failure: ArchiveRefusedError | null = null;
      let inputDone = false;
      let entryCount = 0;
      let totalOut = 0;
      let open = false;
      let current: { out: number; compressed: number; input: number } | null = null;
      let pendingSlices: Uint8Array[] = [];
      let head = [...first];
      let tail: Uint8Array = new Uint8Array(0);
      const remember = (chunk: Uint8Array): void => {
        const joined = new Uint8Array(tail.length + chunk.length);
        joined.set(tail);
        joined.set(chunk, tail.length);
        tail = joined.length > EOCD_SEARCH_BYTES ? joined.subarray(joined.length - EOCD_SEARCH_BYTES) : joined;
      };

      const fail = (reason: ArchiveRefusal): void => { failure ??= new ArchiveRefusedError(reason); };

      const unzip = new Unzip((file) => {
        if (failure !== null) return;
        entryCount += 1;
        if (entryCount > limits.maxEntries) { fail('too-many-entries'); return; }
        let path: string;
        try { path = checkArchivePath(file.name, limits); } catch (error) { fail(error instanceof ArchiveRefusedError ? error.reason : 'unsafe-path'); return; }
        const directory = file.name.endsWith('/') || file.name.endsWith('\\');
        if (!directory) {
          if (seen.has(path)) { fail('duplicate-path'); return; }
          seen.add(path);
        }
        if (file.compression !== 0 && file.compression !== 8) { fail('unsupported'); return; }
        if (!directory) {
          queue.push({ t: 'file', path });
          open = true;
          current = { out: 0, compressed: file.size ?? 0, input: 0 };
          if (file.originalSize !== undefined && file.originalSize > limits.maxEntryBytes) { fail('entry-too-large'); return; }
        }
        file.ondata = (error, chunk, final) => {
          if (failure !== null) return;
          if (error !== null && error !== undefined) { fail('malformed'); return; }
          if (directory) return;
          const state = current;
          if (state === null) return;
          if (chunk.length > 0) {
            state.out += chunk.length;
            totalOut += chunk.length;
            if (state.out > limits.maxEntryBytes) { fail('entry-too-large'); file.terminate(); return; }
            if (totalOut > limits.maxTotalBytes) { fail('too-large'); file.terminate(); return; }
            const compressed = state.compressed > 0 ? state.compressed : Math.max(state.input, 1);
            if (state.out > limits.ratioFloorBytes && state.out / compressed > limits.maxRatio) { fail('ratio'); file.terminate(); return; }
            queue.push({ t: 'data', chunk });
          }
          if (final) { queue.push({ t: 'end' }); open = false; current = null; }
        };
        try {
          file.start();
        } catch {
          fail('unsupported');
        }
      });
      unzip.register(UnzipInflate);

      const pump = async (): Promise<void> => {
        if (pendingSlices.length === 0) {
          if (head.length > 0) {
            pendingSlices = head.flatMap((chunk) => slices(chunk));
            head = [];
          } else {
            const next = await rest.next();
            if (next.done === true) {
              inputDone = true;
              try { unzip.push(new Uint8Array(0), true); } catch { fail('malformed'); }
              if (failure === null && (open || !endsWithDirectoryRecord(tail))) fail('malformed');
              return;
            }
            pendingSlices = slices(next.value);
          }
        }
        const slice = pendingSlices.shift();
        if (slice === undefined) return;
        remember(slice);
        if (current !== null) current.input += slice.length;
        try { unzip.push(slice, false); } catch { fail('malformed'); }
      };

      const nextEvent = async (): Promise<Event | undefined> => {
        for (;;) {
          if (failure !== null) throw failure;
          const event = queue.shift();
          if (event !== undefined) return event;
          if (inputDone) return undefined;
          await pump();
        }
      };

      for (;;) {
        const event = await nextEvent();
        if (event === undefined) return;
        if (event.t !== 'file') throw new ArchiveRefusedError('malformed');
        let used = false;
        let ended = false;
        const body = async function* (): AsyncGenerator<Uint8Array> {
          if (used) throw new Error('The entry body was already read.');
          used = true;
          for (;;) {
            const part = await nextEvent();
            if (part === undefined || part.t === 'file') throw new ArchiveRefusedError('malformed');
            if (part.t === 'end') { ended = true; return; }
            yield part.chunk;
          }
        };
        yield makeEntry(event.path, body);
        if (!used) for await (const chunk of body()) void chunk;
        else if (!ended) for (;;) {
          // The importer stopped reading early: drain what is left of the entry (still counted against every cap).
          const part = await nextEvent();
          if (part === undefined || part.t === 'file') throw new ArchiveRefusedError('malformed');
          if (part.t === 'end') break;
        }
      }
    },
  };
}

function slices(chunk: Uint8Array): Uint8Array[] {
  if (chunk.length <= SLICE_BYTES) return chunk.length === 0 ? [] : [chunk];
  const out: Uint8Array[] = [];
  for (let at = 0; at < chunk.length; at += SLICE_BYTES) out.push(chunk.subarray(at, Math.min(chunk.length, at + SLICE_BYTES)));
  return out;
}

export interface OpenArchiveOptions {
  limits?: Partial<ArchiveLimits>;
  /** The display file name of a plain (non-ZIP) export: becomes the one entry's path (a name that is not a safe path becomes `file`). */
  fileName?: string;
}

/**
 * Opens `source` (any async iterable of bytes: a blob stream, a file stream) as an `ImportArchive`: a ZIP when it starts with a ZIP signature, otherwise one plain file. Reads only the first chunk
 * before returning.
 */
export async function openImportArchive(source: AsyncIterable<Uint8Array>, options: OpenArchiveOptions = {}): Promise<ImportArchive> {
  const limits: ArchiveLimits = { ...DEFAULT_ARCHIVE_LIMITS, ...options.limits };
  const iterator = source[Symbol.asyncIterator]();
  const first: Uint8Array[] = [];
  let have = 0;
  while (have < 4) {
    const next = await iterator.next();
    if (next.done === true) break;
    first.push(next.value);
    have += next.value.byteLength;
  }
  const head = Buffer.concat(first.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))).subarray(0, 4);
  if (isZipStart(head)) return zipArchive(first, iterator, limits);
  return plainArchive(first, iterator, options.fileName ?? 'file', limits);
}
