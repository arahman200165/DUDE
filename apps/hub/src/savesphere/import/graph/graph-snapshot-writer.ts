import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';

/**
 * Writes a Graph snapshot ZIP (32-SS3, Milestone 918; layout in `graph-snapshot.ts`) to a file, streaming: an entry's bytes arrive in chunks (a blob is read as a stream), so a snapshot of gigabytes of
 * resources never sits in memory. Text entries are deflated, resources stored. The caller owns the file (a private work directory) and puts it into the blob store afterwards.
 */
export interface SnapshotEntry {
  name: string;
  compress: boolean;
  /** The bytes, whole or in chunks. */
  data: Uint8Array | AsyncIterable<Uint8Array>;
}

/** The largest snapshot written: the parse reads it under the 4 GiB archive cap, and a classic ZIP has no room past 4 GiB. */
export const SNAPSHOT_MAX_BYTES = 3.5 * 1024 ** 3;

export async function writeSnapshotZip(target: string, entries: AsyncIterable<SnapshotEntry> | Iterable<SnapshotEntry>): Promise<void> {
  const out = createWriteStream(target, { flags: 'w' });
  const failed = new Promise<never>((_, reject) => { out.once('error', reject); });
  failed.catch(() => undefined);
  const queue: Uint8Array[] = [];
  let zipError: Error | null = null;
  let ended = false;
  const zip = new Zip((error, chunk, final) => {
    if (error !== null) { zipError = error; return; }
    queue.push(chunk);
    if (final) ended = true;
  });
  const drain = async (): Promise<void> => {
    if (zipError !== null) throw zipError;
    while (queue.length > 0) {
      const chunk = queue.shift()!;
      if (!out.write(chunk)) await Promise.race([once(out, 'drain'), failed]);
    }
  };
  try {
    for await (const entry of entries) {
      const file = entry.compress ? new ZipDeflate(entry.name, { level: 6 }) : new ZipPassThrough(entry.name);
      zip.add(file);
      if (entry.data instanceof Uint8Array) {
        file.push(entry.data, true);
        await drain();
      } else {
        let wrote = false;
        for await (const chunk of entry.data) {
          file.push(chunk, false);
          wrote = true;
          await drain();
        }
        file.push(new Uint8Array(0), true);
        await drain();
        void wrote;
      }
    }
    zip.end();
    await drain();
    if (!ended) await drain();
    out.end();
    await Promise.race([once(out, 'finish'), failed]);
  } catch (error) {
    out.destroy();
    throw error;
  }
}
