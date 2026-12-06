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

  it('sends the collection, tag and link writes with CSRF to the Hub routes and maps their refusals (Milestone 872)', async () => {
    const coll = { id: 'c1', kind: 'notebook', name: 'N', parentId: null, sort: 0, revision: 1, createdAt: 'x', updatedAt: 'x', trashedAt: null };
    const tagRow = { id: 't1', name: 'x', createdAt: 'x', itemCount: 1 };
    const linkRow = { id: 'l1', kind: 'related', source: 'manual', fromItemId: 'a', fromBlockId: null, toItemId: 'b', toBlockId: null, targetText: null, label: 'see', createdAt: 'x' };
    const { port, calls } = setup((call) => {
      if (call.url.includes('/tags/') && call.url.endsWith('/merge')) return { status: 200, body: { moved: 3, tag: tagRow } };
      if (call.url.includes('/tags/')) return { status: 200, body: tagRow };
      if (call.url.endsWith('/collections/reorder')) return { status: 200, body: { collections: [coll] } };
      if (call.url.includes('/collections')) return { status: 200, body: coll };
      if (call.url.endsWith('/links') || call.url.includes('/links/')) return call.method === 'DELETE' ? { status: 200, body: { ok: true } } : { status: 200, body: linkRow };
      return { status: 200, body: {} };
    });
    hubCsrf.set('csrf-2');
    await port.createCollection({ name: 'N', parentId: null });
    await port.updateCollection('c1', { parentId: 'c2' });
    await port.reorderCollections({ parentId: null, orderedIds: ['c1'] });
    await port.trashCollection('c1');
    await port.restoreCollection('c1');
    await port.renameTag('t1', 'y');
    await expect(port.mergeTags('t1', 't2')).resolves.toMatchObject({ moved: 3 });
    await port.createLink({ fromItemId: 'a', toItemId: 'b', kind: 'related', label: 'see' });
    await port.updateLinkLabel('l1', null);
    await expect(port.deleteLink('l1')).resolves.toBeUndefined();
    expect(calls.map((c) => [c.method, c.url.replace('/api/v1/savesphere', '')])).toEqual([
      ['POST', '/collections'], ['PATCH', '/collections/c1'], ['POST', '/collections/reorder'], ['POST', '/collections/c1/trash'], ['POST', '/collections/c1/restore'],
      ['PATCH', '/tags/t1'], ['POST', '/tags/t1/merge'], ['POST', '/links'], ['PATCH', '/links/l1'], ['DELETE', '/links/l1'],
    ]);
    expect(calls.every((c) => c.headers['X-DUDE-CSRF'] === 'csrf-2')).toBe(true);
    expect(calls[1]!.body).toEqual({ parentId: 'c2' });
    expect(calls[6]!.body).toEqual({ targetId: 't2' });
    expect(calls[8]!.body).toEqual({ label: null });
  });

  it('reads collections including trashed ones and searches by query without CSRF (Milestone 872)', async () => {
    const { port, calls } = setup((call) => (call.url.includes('/search') ? { status: 200, body: { results: [], nextOffset: null } } : { status: 200, body: { collections: [] } }));
    await port.listCollections({ includeTrashed: true });
    await port.search('road map', { limit: 9 });
    expect(calls.map((c) => c.url)).toEqual(['/api/v1/savesphere/collections?includeTrashed=true', '/api/v1/savesphere/search?q=road+map&limit=9']);
    expect(calls.every((c) => c.headers['X-DUDE-CSRF'] === undefined)).toBe(true);
  });

  it('turns a cycle, a depth refusal and a tag clash into fixed sentences with their reasons (Milestone 872)', async () => {
    const cases: [number, string, string, string][] = [
      [409, 'conflict', 'cycle', 'cannot be moved into itself'],
      [400, 'bad-request', 'depth-exceeded', 'limit of 8 levels'],
      [409, 'conflict', 'tag-exists', 'Merge the two tags'],
    ];
    for (const [status, code, reason, sentence] of cases) {
      const { port } = setup(() => ({ status, body: envelope(code, 'Hub words', reason) }));
      hubCsrf.set('c');
      await expect(port.updateCollection('c1', { parentId: 'c2' })).rejects.toMatchObject({ name: 'SaveSphereError', reason, message: expect.stringContaining(sentence) });
    }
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
