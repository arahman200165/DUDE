import { describe, expect, it } from 'vitest';
import { ImageUrlCache } from './savesphere-image-cache';

const SHA = (c: string): string => c.repeat(64);

function rig(maxConcurrent?: number) {
  const calls: string[] = [];
  const gates = new Map<string, { resolve: (b: Blob) => void; reject: (e: Error) => void }>();
  const created: string[] = [];
  const revoked: string[] = [];
  const cache = new ImageUrlCache({
    fetchBlob: sha => {
      calls.push(sha);
      return new Promise<Blob>((resolve, reject) => gates.set(sha, { resolve, reject }));
    },
    createUrl: () => {
      const url = `blob:test/${created.length}`;
      created.push(url);
      return url;
    },
    revokeUrl: url => revoked.push(url),
    ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
  });
  const finish = (c: string): void => gates.get(SHA(c))!.resolve(new Blob(['x'], { type: 'image/png' }));
  return { cache, calls, created, revoked, finish, gates };
}
const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

describe('ImageUrlCache', () => {
  it('fetches an attachment once, shares the request, and hands every node the same object URL', async () => {
    const r = rig();
    const first = r.cache.resolve(SHA('a'));
    const second = r.cache.resolve(SHA('a'));
    expect(r.calls).toEqual([SHA('a')]);
    r.finish('a');
    expect(await first).toBe('blob:test/0');
    expect(await second).toBe('blob:test/0');
    expect(await r.cache.resolve(SHA('a'))).toBe('blob:test/0');
    expect(r.calls).toHaveLength(1);
    expect(r.cache.urlCount).toBe(1);
  });

  it('caps the fetches in flight and starts the next waiting one as each finishes', async () => {
    const r = rig(2);
    const results = ['a', 'b', 'c', 'd'].map(c => r.cache.resolve(SHA(c)));
    expect(r.calls).toEqual([SHA('a'), SHA('b')]);
    expect(r.cache.load).toEqual({ running: 2, queued: 2 });
    r.finish('a');
    await flush();
    expect(r.calls).toEqual([SHA('a'), SHA('b'), SHA('c')]);
    r.finish('b');
    r.finish('c');
    await flush();
    expect(r.calls).toHaveLength(4);
    r.finish('d');
    expect((await Promise.all(results)).length).toBe(4);
    expect(r.cache.load).toEqual({ running: 0, queued: 0 });
  });

  it('does not remember a failure: the next ask fetches again', async () => {
    const r = rig();
    const failed = r.cache.resolve(SHA('a'));
    r.gates.get(SHA('a'))!.reject(new Error('offline'));
    await expect(failed).rejects.toThrow('offline');
    await flush();
    const retry = r.cache.resolve(SHA('a'));
    expect(r.calls).toHaveLength(2);
    r.finish('a');
    expect(await retry).toBe('blob:test/0');
  });

  it('revokes every URL on destroy, refuses later asks and never creates a URL for bytes that arrive afterwards', async () => {
    const r = rig(1);
    const done = r.cache.resolve(SHA('a'));
    r.finish('a');
    await done;
    const inflight = r.cache.resolve(SHA('b'));
    const queued = r.cache.resolve(SHA('c'));
    r.cache.destroy();
    expect(r.revoked).toEqual(['blob:test/0']);
    expect(r.cache.urlCount).toBe(0);
    r.finish('b');
    await expect(inflight).rejects.toThrow();
    queued.catch(() => undefined);
    expect(r.created).toEqual(['blob:test/0']);
    await expect(r.cache.resolve(SHA('a'))).rejects.toThrow();
    r.cache.destroy();
    expect(r.revoked).toHaveLength(1);
  });
});
