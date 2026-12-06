import { beforeAll, describe, expect, it } from 'vitest';
import { hubCsrf } from '../hub/hub-csrf';
import { createHubWebSaveSphere } from './hub-web-savesphere.adapter';
import { SaveSphereError } from './savesphere.port';
import { item } from './testing/fake-savesphere-port';

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown; credentials: RequestCredentials | undefined }
type Responder = (call: Call) => { status: number; body?: unknown };

function setup(responder: Responder, loadApiClient: () => Promise<typeof import('@dude/api-client')> = () => import('@dude/api-client')) {
  hubCsrf.clear();
  const calls: Call[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const call: Call = { url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined, credentials: init.credentials };
    calls.push(call);
    const r = responder(call);
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { port: createHubWebSaveSphere({ loadApiClient, fetch: fakeFetch }), calls };
}

const envelope = (code: string, message: string, reason?: string) => ({ error: { code, message, ...(reason ? { reason } : {}) } });

describe('Hub web SaveSphere adapter', () => {
  beforeAll(async () => { await import('@dude/api-client'); }, 30_000);

  it('reads over the same-origin cookie session without a CSRF header', async () => {
    const { port, calls } = setup(() => ({ status: 200, body: { items: [item('a')], nextCursor: 'c1' } }));
    await expect(port.listItems({ limit: 10, tag: 'x' })).resolves.toMatchObject({ items: [{ id: 'a' }], nextCursor: 'c1' });
    expect(calls[0]).toMatchObject({ method: 'GET', credentials: 'same-origin' });
    expect(calls[0].url).toBe('/api/v1/savesphere/items?limit=10&tag=x');
    expect(calls[0].headers['X-DUDE-CSRF']).toBeUndefined();
    expect(port).toMatchObject({ kind: 'hub-web', available: true });
  });

  it('honors CSRF on every write, using the token the boot learned', async () => {
    const { port, calls } = setup((call) => (call.method === 'PATCH' ? { status: 200, body: { status: 'applied', item: item('a', { revision: 2, title: 'T' }) } } : { status: 200, body: item('a', { revision: 3 }) }));
    hubCsrf.set('csrf-1');
    await port.updateItem('a', { basedOnRevision: 1, patch: { title: 'T' } });
    await port.trashItem('a');
    await port.createItem({ type: 'note' });
    expect(calls.map((c) => [c.method, c.headers['X-DUDE-CSRF']])).toEqual([['PATCH', 'csrf-1'], ['POST', 'csrf-1'], ['POST', 'csrf-1']]);
    expect(calls[0]).toMatchObject({ url: '/api/v1/savesphere/items/a', body: { basedOnRevision: 1, patch: { title: 'T' } } });
  });

  it('returns the committed outcome of a conflict-copied edit instead of failing', async () => {
    const outcome = { status: 'conflict-copied', item: item('a', { revision: 4 }), conflictCopyId: 'copy-1' };
    const { port } = setup(() => ({ status: 409, body: { ...envelope('conflict', 'merged into a copy', 'revision-conflict'), outcome } }));
    hubCsrf.set('c');
    await expect(port.updateItem('a', { basedOnRevision: 1, patch: { tags: ['a'] } })).resolves.toMatchObject({ status: 'conflict-copied', conflictCopyId: 'copy-1' });
  });

  it('maps failures to SaveSphereError kinds', async () => {
    const answers: [number, unknown, string][] = [
      [401, envelope('unauthorized', 'no'), 'unauthorized'],
      [404, envelope('not-found', 'gone', 'not-found'), 'not-found'],
      [503, envelope('hub-transferred', 'moved'), 'transferred'],
      [500, envelope('internal', 'oops'), 'unreachable'],
      [409, envelope('conflict', 'stale', 'stale-revision'), 'conflict'],
    ];
    for (const [status, body, kind] of answers) {
      const { port } = setup(() => ({ status, body }));
      await expect(port.getItem('a')).rejects.toMatchObject({ name: 'SaveSphereError', kind });
    }
    const { port } = setup(() => { throw new TypeError('Failed to fetch'); });
    await expect(port.getItem('a')).rejects.toMatchObject({ kind: 'unreachable' });
  });

  it('treats a client chunk that will not load as an unreachable Hub and loads it again on the next call', async () => {
    let attempts = 0;
    const { port } = setup(() => ({ status: 200, body: { tags: [] } }), () => {
      attempts++;
      return attempts === 1 ? Promise.reject(new Error('chunk failed')) : import('@dude/api-client');
    });
    await expect(port.listTags()).rejects.toBeInstanceOf(SaveSphereError);
    await expect(port.listTags()).resolves.toEqual({ tags: [] });
    expect(attempts).toBe(2);
  });
});
