import type { ReplicaEngineFiles } from './sync-engine';

/**
 * Attachment bytes on the Android replica (32-SS2, Milestone 880, PD-174): content-addressed files under the app's private document directory (`savesphere-blobs/`),
 * `<sha256>` once complete and `<sha256>.part` while a download is in flight (so an interrupted download resumes and a partial file is never mistaken for a blob).
 * The PURE half is `createBlobFileStore`: naming, the digest check that keeps a name from escaping the folder, append-at-the-right-offset, commit-by-rename with a size
 * check, delete of both files and the wipe. It talks to a tiny `BlobFs` port, so a node spec runs it over an in-memory fake; `expoBlobFs` is the thin
 * `expo-file-system` adapter (lazy import, so nothing native loads in a node run) and the only place that touches the platform. No permission: the folder is app-private.
 */

export const BLOB_DIRECTORY = 'savesphere-blobs';
const SHA256 = /^[0-9a-f]{64}$/;

/** What the store needs of a file layer; names are bare file names inside the blob folder, never paths. */
export interface BlobFs {
  /** The size of the named file, or null when it does not exist. */
  size(name: string): Promise<number | null>;
  /** Appends to the named file, creating it when missing. */
  append(name: string, bytes: Uint8Array): Promise<void>;
  /** Reads `length` bytes from `offset` (fewer at the end of the file). */
  read(name: string, offset: number, length: number): Promise<Uint8Array>;
  /** Moves `from` over `to` (replacing it). */
  rename(from: string, to: string): Promise<void>;
  /** Removes the named file; a missing file is not an error. */
  remove(name: string): Promise<void>;
  /** Removes the whole folder and everything in it; a missing folder is not an error. */
  removeAll(): Promise<void>;
  /** A `file://` URI the system can open or share, or null when the file does not exist. */
  uri(name: string): Promise<string | null>;
}

export interface BlobFileStore extends ReplicaEngineFiles {
  /** The `file://` URI of a COMPLETE blob, or null (absent or still partial). */
  uriOf(sha256: string): Promise<string | null>;
  /** True when the complete blob is on this device. */
  has(sha256: string): Promise<boolean>;
  /** Reads up to `length` bytes of a COMPLETE blob from `offset` (fewer at the end); null when the blob is not on this device. A `.part` file is never read. */
  read(sha256: string, offset: number, length: number): Promise<Uint8Array | null>;
  /** Deletes every blob and partial file (the local copy is being deleted, the Hub or environment changed, or the device was reset). */
  deleteAll(): Promise<void>;
}

const finalName = (sha256: string): string => {
  const sha = sha256.toLowerCase();
  if (!SHA256.test(sha)) throw new Error('A blob is named by its SHA-256 digest.');
  return sha;
};
const partName = (sha256: string): string => `${finalName(sha256)}.part`;

export function createBlobFileStore(fs: BlobFs): BlobFileStore {
  return {
    async delete(sha256) {
      await fs.remove(finalName(sha256));
      await fs.remove(partName(sha256));
    },
    async partialSize(sha256) {
      return (await fs.size(partName(sha256))) ?? 0;
    },
    async append(sha256, offset, bytes) {
      const name = partName(sha256);
      const have = (await fs.size(name)) ?? 0;
      if (have !== offset) throw new Error('A blob piece must continue the partial file where it ends.');
      await fs.append(name, bytes);
    },
    readPartial: (sha256, offset, length) => fs.read(partName(sha256), offset, length),
    async commit(sha256, size) {
      const name = partName(sha256);
      const have = await fs.size(name);
      if (have !== size) {
        await fs.remove(name);
        throw new Error('The downloaded file is not the size its record says and was discarded.');
      }
      await fs.rename(name, finalName(sha256));
    },
    discardPartial: (sha256) => fs.remove(partName(sha256)),
    async uriOf(sha256) {
      return (await fs.size(finalName(sha256))) === null ? null : fs.uri(finalName(sha256));
    },
    async has(sha256) {
      return (await fs.size(finalName(sha256))) !== null;
    },
    async read(sha256, offset, length) {
      const name = finalName(sha256);
      return (await fs.size(name)) === null ? null : fs.read(name, offset, length);
    },
    deleteAll: () => fs.removeAll(),
  };
}

/** The `expo-file-system` (SDK 57 `File` and `Directory`) adapter. Reads and appends are bounded by the engine's 2 MiB pieces. */
export function expoBlobFs(): BlobFs {
  type System = typeof import('expo-file-system');
  let loaded: Promise<{ system: System; directory: InstanceType<System['Directory']> }> | null = null;
  const open = (): Promise<{ system: System; directory: InstanceType<System['Directory']> }> => {
    loaded ??= import('expo-file-system').then((system) => {
      const directory = new system.Directory(system.Paths.document, BLOB_DIRECTORY);
      if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
      return { system, directory };
    });
    return loaded;
  };
  const fileOf = async (name: string): Promise<InstanceType<System['File']>> => {
    const { system, directory } = await open();
    return new system.File(directory, name);
  };
  return {
    async size(name) {
      const file = await fileOf(name);
      return file.exists ? file.size : null;
    },
    async append(name, bytes) {
      const file = await fileOf(name);
      if (!file.exists) file.create({ intermediates: true });
      file.write(bytes, { append: true });
    },
    async read(name, offset, length) {
      const { system } = await open();
      const handle = (await fileOf(name)).open(system.FileMode.ReadOnly);
      try {
        handle.offset = offset;
        return handle.readBytes(length);
      } finally {
        handle.close();
      }
    },
    async rename(from, to) {
      const source = await fileOf(from);
      const target = await fileOf(to);
      if (target.exists) target.delete();
      await source.move(target, { overwrite: true });
    },
    async remove(name) {
      const file = await fileOf(name);
      if (file.exists) file.delete();
    },
    async removeAll() {
      const { system } = await open();
      const directory = new system.Directory(system.Paths.document, BLOB_DIRECTORY);
      if (directory.exists) directory.delete();
      loaded = null;
    },
    async uri(name) {
      const file = await fileOf(name);
      return file.exists ? file.uri : null;
    },
  };
}
