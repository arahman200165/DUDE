import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFsBlobStore, createMemoryBlobStore } from './blob-store.js';
import { sha256Of } from './replica-fixtures.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true }); });

describe.each([
  ['file store', (): ReturnType<typeof createFsBlobStore> => { const d = mkdtempSync(path.join(tmpdir(), 'dude-blobs-')); dirs.push(d); return createFsBlobStore(d); }],
  ['memory store', createMemoryBlobStore],
])('%s', (_name, make) => {
  const data = Uint8Array.from({ length: 1000 }, (_, i) => (i * 7) & 0xff);
  const sha = sha256Of(data);

  it('writes in pieces, resumes from the partial size and publishes only a verified blob', () => {
    const store = make();
    expect(store.size(sha)).toBeNull();
    store.append(sha, 0, data.slice(0, 400));
    expect(store.partialSize(sha)).toBe(400);
    expect(() => store.append(sha, 100, data.slice(400))).toThrow();
    store.append(sha, 400, data.slice(400));
    expect(store.size(sha)).toBeNull();
    store.commit(sha, 1000);
    expect(store.size(sha)).toBe(1000);
    expect(store.partialSize(sha)).toBe(0);
    expect(store.read(sha)).toEqual(data);
    expect(store.read(sha, 10, 19)).toEqual(data.slice(10, 20));
    store.delete(sha);
    expect(store.read(sha)).toBeNull();
  });

  it('discards a download with the wrong size or digest and never serves it', () => {
    const store = make();
    store.append(sha, 0, data.slice(0, 999));
    expect(() => store.commit(sha, 1000)).toThrow(/wrong size/);
    expect(store.partialSize(sha)).toBe(0);
    const forged = data.slice().reverse();
    store.append(sha, 0, forged);
    expect(() => store.commit(sha, 1000)).toThrow(/SHA-256/);
    expect(store.size(sha)).toBeNull();
    expect(store.partialSize(sha)).toBe(0);
  });

  it('accepts only a lower-case SHA-256 key (a Hub-supplied name is never a path)', () => {
    const store = make();
    for (const key of ['../x', 'A'.repeat(64), 'abc', `${'a'.repeat(63)}/`]) expect(() => store.append(key, 0, data), key).toThrow();
  });
});

describe('file store layout', () => {
  it('keeps every blob under its two-letter shard inside the directory', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'dude-blobs-'));
    dirs.push(d);
    const store = createFsBlobStore(d);
    const bytes = Uint8Array.from([1, 2, 3]);
    store.append(sha256Of(bytes), 0, bytes);
    store.commit(sha256Of(bytes), 3);
    expect(readdirSync(path.join(d, sha256Of(bytes).slice(0, 2)))).toEqual([sha256Of(bytes)]);
  });
});
