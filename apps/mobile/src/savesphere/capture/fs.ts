import { CAPTURE_DIRECTORY } from './format';

/**
 * The file layer of the capture queue (32-SS3, Milestone 902). Every name is RELATIVE to the capture root (`<filesDir>/savesphere-capture`): `<key>` for a capture directory and
 * `<key>/<file>` for a file in it. The queue logic is pure over this port, so a node spec runs it over an in-memory fake; `expoCaptureFs` is the thin `expo-file-system` adapter (lazy
 * import, so nothing native loads in a node run) and the only place that touches the platform. No permission: the folder is app-private.
 */
export interface CaptureFs {
  /** The names of the entries directly under `dir` ('' is the root), or `[]` when it does not exist. */
  list(dir: string): Promise<string[]>;
  exists(name: string): Promise<boolean>;
  /** The size of the file, or null when it does not exist (or is a directory). */
  size(name: string): Promise<number | null>;
  readText(name: string): Promise<string | null>;
  /** Creates the file or replaces its content, creating the folders on the way. NOT atomic: the queue writes a `.tmp` and calls [rename]. */
  writeText(name: string, text: string): Promise<void>;
  /** Moves `from` over `to` (replacing it). */
  rename(from: string, to: string): Promise<void>;
  /** Removes a file; a missing file is not an error. */
  remove(name: string): Promise<void>;
  /** Removes a folder and everything in it; a missing folder is not an error. */
  removeDirectory(name: string): Promise<void>;
  /** Copies the file behind a `file://` or `content://` URI into the queue (replacing it) without loading it into JavaScript, and answers its size. */
  copyIn(sourceUri: string, name: string): Promise<number>;
  /** The absolute location of a queue file as a `file://` URI or path (what the native transport takes; `nativeFilePath` normalises it). */
  absolutePath(name: string): Promise<string>;
}

/** The `expo-file-system` (SDK 57 `File` and `Directory`) adapter over `<document>/savesphere-capture`. */
export function expoCaptureFs(): CaptureFs {
  type System = typeof import('expo-file-system');
  let loaded: Promise<{ system: System; root: InstanceType<System['Directory']> }> | null = null;
  const open = (): Promise<{ system: System; root: InstanceType<System['Directory']> }> => {
    loaded ??= import('expo-file-system').then((system) => {
      const root = new system.Directory(system.Paths.document, CAPTURE_DIRECTORY);
      if (!root.exists) root.create({ intermediates: true, idempotent: true });
      return { system, root };
    });
    return loaded;
  };
  const segments = (name: string): string[] => name.split('/').filter((part) => part.length > 0);
  const checked = (name: string): string[] => {
    const parts = segments(name);
    if (parts.some((part) => part === '..' || part === '.' || part.includes('\\') || part.includes('\0'))) throw new Error('A capture queue name cannot leave the queue.');
    return parts;
  };
  const fileOf = async (name: string): Promise<InstanceType<System['File']>> => {
    const { system, root } = await open();
    return new system.File(root, ...checked(name));
  };
  const directoryOf = async (name: string): Promise<InstanceType<System['Directory']>> => {
    const { system, root } = await open();
    return new system.Directory(root, ...checked(name));
  };
  const ensureParent = async (name: string): Promise<void> => {
    const parts = checked(name).slice(0, -1);
    if (parts.length === 0) return;
    const { system, root } = await open();
    const parent = new system.Directory(root, ...parts);
    if (!parent.exists) parent.create({ intermediates: true, idempotent: true });
  };
  return {
    async list(dir) {
      const directory = dir === '' ? (await open()).root : await directoryOf(dir);
      return directory.exists ? directory.list().map((entry) => entry.name) : [];
    },
    async exists(name) {
      const { system, root } = await open();
      const parts = checked(name);
      return new system.File(root, ...parts).exists || new system.Directory(root, ...parts).exists;
    },
    async size(name) {
      const file = await fileOf(name);
      return file.exists ? file.size : null;
    },
    async readText(name) {
      const file = await fileOf(name);
      return file.exists ? file.textSync() : null;
    },
    async writeText(name, text) {
      await ensureParent(name);
      const file = await fileOf(name);
      if (!file.exists) file.create({ intermediates: true });
      file.write(text);
    },
    async rename(from, to) {
      const source = await fileOf(from);
      const target = await fileOf(to);
      await source.move(target, { overwrite: true });
    },
    async remove(name) {
      const file = await fileOf(name);
      if (file.exists) file.delete();
    },
    async removeDirectory(name) {
      const directory = await directoryOf(name);
      if (directory.exists) directory.delete();
    },
    async copyIn(sourceUri, name) {
      await ensureParent(name);
      const { system } = await open();
      const source = new system.File(sourceUri);
      const target = await fileOf(name);
      await source.copy(target, { overwrite: true });
      return target.size;
    },
    async absolutePath(name) {
      return (await fileOf(name)).uri;
    },
  };
}
