import { watch, type FSWatcher } from 'node:fs';
import { sep } from 'node:path';

/**
 * The folder watcher of the Markdown mirror's incoming side (32-SS3, Milestone 920): one recursive `fs.watch` per grant. It reports relative, `/`-separated paths (nothing is read here) and
 * `overflow` when Windows drops events (a call without a file name). The service settles, filters and reads; this file only watches, and it has no verb that changes a file.
 */
export interface MirrorWatchHandle { close(): void }

export function watchMirrorFolder(root: string, onPath: (rel: string) => void, onOverflow: () => void, onError: () => void): MirrorWatchHandle | null {
  let watcher: FSWatcher;
  try {
    watcher = watch(root, { recursive: true, persistent: false }, (_event, filename) => {
      if (filename === null || filename === undefined || String(filename).length === 0) { onOverflow(); return; }
      onPath(String(filename).split(sep).join('/'));
    });
  } catch { return null; }
  watcher.on('error', () => { try { watcher.close(); } catch { /* already closed */ } onError(); });
  return { close: (): void => { try { watcher.close(); } catch { /* already closed */ } } };
}
