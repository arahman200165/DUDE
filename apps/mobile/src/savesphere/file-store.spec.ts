import { describe, expect, it } from 'vitest';
import { createBlobFileStore, type BlobFs } from './file-store';

const SHA = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

function memoryFs() {
  const files = new Map<string, Uint8Array>();
  const fs: BlobFs = {
    size: async (name) => files.get(name)?.byteLength ?? null,
    append: async (name, bytes) => {
      const old = files.get(name) ?? new Uint8Array(0);
      const next = new Uint8Array(old.byteLength + bytes.byteLength);
      next.set(old); next.set(bytes, old.byteLength);
      files.set(name, next);
    },
    read: async (name, offset, length) => (files.get(name) ?? new Uint8Array(0)).slice(offset, offset + length),
    rename: async (from, to) => { const data = files.get(from); if (data === undefined) throw new Error('missing'); files.delete(from); files.set(to, data); },
    remove: async (name) => { files.delete(name); },
    removeAll: async () => { files.clear(); },
    uri: async (name) => (files.has(name) ? `file:///blobs/${name}` : null),
  };
  return { files, fs, store: createBlobFileStore(fs) };
}

describe('blob file store (PD-174)', () => {
  it('writes a download to a .part file, resumes it, hash-reads it back and publishes it by rename', async () => {
    const { files, store } = memoryFs();
    expect(await store.partialSize(SHA)).toBe(0);
    await store.append(SHA, 0, Uint8Array.of(1, 2, 3));
    expect(await store.partialSize(SHA)).toBe(3);
    await store.append(SHA, 3, Uint8Array.of(4, 5));
    expect([...await store.readPartial(SHA, 1, 3)]).toEqual([2, 3, 4]);
    expect(await store.has(SHA)).toBe(false);
    expect(await store.uriOf(SHA)).toBeNull();
    await store.commit(SHA, 5);
    expect([...files.keys()]).toEqual([SHA]);
    expect(await store.partialSize(SHA)).toBe(0);
    expect(await store.has(SHA)).toBe(true);
    expect(await store.uriOf(SHA)).toBe(`file:///blobs/${SHA}`);
    // A complete blob reads back by range; a partial file or a missing blob never does.
    expect([...(await store.read(SHA, 1, 3))!]).toEqual([2, 3, 4]);
    expect(await store.read('b'.repeat(64), 0, 4)).toBeNull();
  });

  it('refuses a piece that does not continue the partial file where it ends', async () => {
    const { store } = memoryFs();
    await store.append(SHA, 0, Uint8Array.of(1, 2));
    await expect(store.append(SHA, 5, Uint8Array.of(9))).rejects.toThrow(/continue/);
    await expect(store.append(SHA, 0, Uint8Array.of(9))).rejects.toThrow(/continue/);
    expect(await store.partialSize(SHA)).toBe(2);
  });

  it('refuses to commit a partial file of the wrong size and discards it', async () => {
    const { files, store } = memoryFs();
    await store.append(SHA, 0, Uint8Array.of(1, 2, 3));
    await expect(store.commit(SHA, 4)).rejects.toThrow(/size/);
    expect(files.size).toBe(0);
    await expect(store.commit(SHA, 4)).rejects.toThrow(/size/);
  });

  it('delete removes the complete file and any partial file; discardPartial keeps the complete one', async () => {
    const { files, store } = memoryFs();
    await store.append(SHA, 0, Uint8Array.of(1)); await store.commit(SHA, 1);
    await store.append(SHA, 0, Uint8Array.of(2));
    await store.discardPartial(SHA);
    expect([...files.keys()]).toEqual([SHA]);
    await store.append(SHA, 0, Uint8Array.of(2));
    await store.delete(SHA);
    expect(files.size).toBe(0);
    await store.delete(OTHER);
  });

  it('only names a file by a SHA-256 digest, so no name can leave the folder, and accepts the digest in either case', async () => {
    const { files, store } = memoryFs();
    for (const bad of ['../x', 'a'.repeat(63), `${SHA}/..`, '']) {
      await expect(store.partialSize(bad)).rejects.toThrow(/SHA-256/);
      await expect(store.delete(bad)).rejects.toThrow(/SHA-256/);
    }
    await store.append(SHA.toUpperCase(), 0, Uint8Array.of(1));
    expect([...files.keys()]).toEqual([`${SHA}.part`]);
  });

  it('deleteAll wipes complete and partial files of every blob', async () => {
    const { files, store } = memoryFs();
    await store.append(SHA, 0, Uint8Array.of(1)); await store.commit(SHA, 1);
    await store.append(OTHER, 0, Uint8Array.of(1));
    await store.deleteAll();
    expect(files.size).toBe(0);
    expect(await store.has(SHA)).toBe(false);
  });
});
