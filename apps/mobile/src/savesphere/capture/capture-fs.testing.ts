import type { CaptureFs } from './fs';

/**
 * An in-memory `CaptureFs` for specs (32-SS3, Milestone 902). Files are `name -> text` (a copied-in file keeps only its size); a folder exists while a file lives under it. It can
 * record the order of every mutation and fail chosen operations, which is how the specs prove "temp file first, rename second" and what a crash in the middle leaves behind.
 * Never imported by production code.
 */
export interface FakeCaptureFs extends CaptureFs {
  /** The files, by name. */
  readonly files: Map<string, { text: string; size: number }>;
  /** `op:name` of every mutation, in order (`write:`, `rename:from>to`, `remove:`, `removeDir:`, `copy:`). */
  readonly log: string[];
  /** Registers a source a picker could hand out: `copyIn(uri, ...)` copies it. */
  addSource(uri: string, size: number): void;
  /** Throws from the matching operation (`write:`, `rename:`, `remove:`, `removeDir:`, `copy:` prefix match on `op:name`). */
  failWhen(match: (entry: string) => boolean, error?: Error): void;
  clearFailures(): void;
  /** Holds every `copyIn` until the returned function is called (to look at the queue while a capture is being created). */
  holdCopies(): () => void;
  put(name: string, text: string): void;
}

export function createFakeCaptureFs(root = '/data/user/0/app/files/savesphere-capture'): FakeCaptureFs {
  const files = new Map<string, { text: string; size: number }>();
  const sources = new Map<string, number>();
  const log: string[] = [];
  let failure: { match: (entry: string) => boolean; error: Error } | null = null;
  let hold: Promise<void> | null = null;
  const note = (entry: string): void => {
    if (failure?.match(entry)) throw failure.error;
    log.push(entry);
  };
  const children = (dir: string): string[] => {
    const prefix = dir === '' ? '' : `${dir}/`;
    const names = new Set<string>();
    for (const name of files.keys()) if (name.startsWith(prefix)) names.add(name.slice(prefix.length).split('/')[0] as string);
    return [...names];
  };
  return {
    files,
    log,
    addSource: (uri, size) => { sources.set(uri, size); },
    failWhen: (match, error = new Error('disk failure')) => { failure = { match, error }; },
    clearFailures: () => { failure = null; },
    holdCopies() {
      let release!: () => void;
      hold = new Promise<void>((resolve) => { release = resolve; });
      return () => { release(); hold = null; };
    },
    put: (name, text) => { files.set(name, { text, size: text.length }); },
    async list(dir) { return children(dir); },
    async exists(name) { return files.has(name) || children(name).length > 0; },
    async size(name) { return files.get(name)?.size ?? null; },
    async readText(name) { return files.get(name)?.text ?? null; },
    async writeText(name, text) { note(`write:${name}`); files.set(name, { text, size: text.length }); },
    async rename(from, to) {
      note(`rename:${from}>${to}`);
      const file = files.get(from);
      if (file === undefined) throw new Error('missing file');
      files.delete(from);
      files.set(to, file);
    },
    async remove(name) { note(`remove:${name}`); files.delete(name); },
    async removeDirectory(name) {
      note(`removeDir:${name}`);
      for (const file of [...files.keys()]) if (file === name || file.startsWith(`${name}/`)) files.delete(file);
    },
    async copyIn(uri, name) {
      if (hold !== null) await hold;
      note(`copy:${name}`);
      const size = sources.get(uri);
      if (size === undefined) throw new Error('missing source');
      files.set(name, { text: '', size });
      return size;
    },
    async absolutePath(name) { return `file://${root}/${name}`; },
  };
}
