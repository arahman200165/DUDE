import { describe, expect, it } from 'vitest';
import { GRAPH_MESSAGE_MAX_BYTES, GraphApiError, createGraphClient, parseRetryAfter } from './graph-client.js';
import { FAKE_GRAPH_ACCESS_MARKER, FakeGraph, GRAPH_HOST } from './fake-graph.js';
import { MICROSOFT_GRAPH_ENDPOINTS } from './graph-oauth.js';

const TOKEN = `${FAKE_GRAPH_ACCESS_MARKER}-1`;

function clientOver(graph: FakeGraph, extra: { getToken?: (o?: { forceRefresh?: boolean }) => Promise<string>; sleeps?: number[]; maxRetries?: number } = {}) {
  return createGraphClient({
    fetch: graph.fetch, endpoints: MICROSOFT_GRAPH_ENDPOINTS, getToken: extra.getToken ?? (() => Promise.resolve(TOKEN)), sleep: (ms) => { extra.sleeps?.push(ms); return Promise.resolve(); }, random: () => 0,
    ...(extra.maxRetries === undefined ? {} : { maxRetries: extra.maxRetries }),
  });
}

const failureOf = async (run: () => Promise<unknown>): Promise<GraphApiError> => {
  try { await run(); } catch (error) { return error as GraphApiError; }
  throw new Error('expected a failure');
};

describe('graph client', () => {
  it('sends only GET with redirects refused and the immutable-id preference, to the Graph host only', async () => {
    const graph = new FakeGraph();
    graph.addMessage({ raw: new Uint8Array([1, 2, 3]) });
    const seen: RequestInit[] = [];
    const client = createGraphClient({
      fetch: (input, init) => { seen.push(init ?? {}); return graph.fetch(input, init); }, endpoints: MICROSOFT_GRAPH_ENDPOINTS, getToken: () => Promise.resolve(TOKEN),
    });
    await client.getMe();
    await client.listFolders();
    await client.getFolder('inbox');
    await client.mailDeltaPage({ folderId: 'inbox', pageSize: 10 });
    await client.categoryPage({ category: "O'Brien", pageSize: 10 });
    await client.getRawMessage([...graph.messages.keys()][0]!);
    await client.findSelfChat('me');
    expect(graph.requests.length).toBeGreaterThanOrEqual(7);
    expect(graph.requests.every((r) => r.method === 'GET' && r.host === GRAPH_HOST)).toBe(true);
    expect(seen.every((i) => i.method === 'GET' && i.redirect === 'error')).toBe(true);
    expect(seen.every((i) => /IdType="ImmutableId"/.test(new Headers(i.headers).get('prefer')!))).toBe(true);
    expect(graph.requests.find((r) => r.query.get('$filter')?.includes('O'))?.query.get('$filter')).toContain("c eq 'O''Brien'");
  });

  it('refuses a link to another origin (and sends the token nowhere else), including a stored delta link', async () => {
    const graph = new FakeGraph();
    const client = clientOver(graph);
    for (const link of ['https://evil.example/v1.0/me/mailFolders/x/messages/delta?$deltatoken=1', 'http://graph.microsoft.com/v1.0/me', 'https://graph.microsoft.com.evil.example/v1.0/me']) {
      const error = await failureOf(() => client.mailDeltaPage({ folderId: 'inbox', link, pageSize: 10 }));
      expect(error).toMatchObject({ kind: 'refused' });
    }
    expect(graph.requests).toEqual([]);
  });

  it('a 410 or syncStateNotFound is a resync, not an error', async () => {
    const graph = new FakeGraph();
    graph.expireDelta();
    const link = `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=0`;
    expect(await clientOver(graph).mailDeltaPage({ folderId: 'inbox', link, pageSize: 10 })).toEqual({ items: [], nextLink: null, deltaLink: null, resync: true });
    graph.failures.set('/me/mailFolders', [{ status: 400, body: { error: { code: 'syncStateNotFound' } } }]);
    expect((await clientOver(graph).mailDeltaPage({ folderId: 'inbox', pageSize: 10 })).resync).toBe(true);
  });

  it('waits the Retry-After (seconds or date) on a 429, backs off with jitter when there is none, and gives up as rate-limited', async () => {
    const graph = new FakeGraph();
    const sleeps: number[] = [];
    graph.failures.set('/me', [{ status: 429, headers: { 'retry-after': '3' } }, { status: 503 }, { status: 504 }]);
    await clientOver(graph, { sleeps }).getMe();
    expect(sleeps).toEqual([3000, 500, 1000]);
    graph.failures.set('/me', Array.from({ length: 6 }, () => ({ status: 429 })));
    expect(await failureOf(() => clientOver(graph, { sleeps, maxRetries: 2 }).getMe())).toMatchObject({ kind: 'rate-limited', status: 429 });
    expect(parseRetryAfter('7', 0)).toBe(7000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter('nonsense', 0)).toBeNull();
  });

  it('a 401 asks for ONE forced token refresh and retries once', async () => {
    const graph = new FakeGraph();
    const asked: boolean[] = [];
    const getToken = (o?: { forceRefresh?: boolean }): Promise<string> => { asked.push(o?.forceRefresh === true); return Promise.resolve(o?.forceRefresh === true ? TOKEN : 'stale'); };
    await clientOver(graph, { getToken }).getMe();
    expect(asked).toEqual([false, true]);
    const again: boolean[] = [];
    const stubborn = (o?: { forceRefresh?: boolean }): Promise<string> => { again.push(o?.forceRefresh === true); return Promise.resolve('stale'); };
    expect(await failureOf(() => clientOver(new FakeGraph(), { getToken: stubborn }).getMe())).toMatchObject({ kind: 'unauthorized' });
    expect(again).toEqual([false, true]);
  });

  it('maps errors to closed kinds carrying no Microsoft text, and a network failure to unavailable', async () => {
    const graph = new FakeGraph();
    const body = { error: { code: 'ErrorItemNotFound', message: 'SECRET-PROVIDER-TEXT for owner@example.test' } };
    for (const [status, kind] of [[403, 'forbidden'], [404, 'not-found'], [500, 'unavailable'], [400, 'refused']] as const) {
      graph.failures.set('/me', [{ status, body }]);
      const error = await failureOf(() => clientOver(graph, { maxRetries: 0 }).getMe());
      expect(error.kind).toBe(kind);
      expect(error.message).not.toContain('SECRET');
      expect(JSON.stringify(error)).not.toContain('owner@example');
    }
    graph.failures.set('/me', [{ status: 0 }]);
    expect(await failureOf(() => clientOver(graph).getMe())).toMatchObject({ kind: 'unavailable', status: null });
  });

  it('caps a raw message and refuses an empty one', async () => {
    const graph = new FakeGraph();
    const empty = graph.addMessage({ raw: new Uint8Array(0) });
    expect(await failureOf(() => clientOver(graph).getRawMessage(empty.id))).toMatchObject({ kind: 'invalid-response' });
    expect(GRAPH_MESSAGE_MAX_BYTES).toBe(25 * 1024 * 1024);
    const huge = (): Promise<Response> => Promise.resolve(new Response('x', { status: 200, headers: { 'content-length': String(GRAPH_MESSAGE_MAX_BYTES + 1) } }));
    const client = createGraphClient({ fetch: huge, endpoints: MICROSOFT_GRAPH_ENDPOINTS, getToken: () => Promise.resolve(TOKEN) });
    expect(await failureOf(() => client.getRawMessage('m'))).toMatchObject({ kind: 'too-large' });
  });

  it('ignores removed entries in a delta page and keeps categories and drafts', async () => {
    const graph = new FakeGraph();
    const keep = graph.addMessage({ raw: new Uint8Array([1]), categories: ['A'] });
    const draft = graph.addMessage({ raw: new Uint8Array([1]), isDraft: true });
    const gone = graph.addMessage({ raw: new Uint8Array([1]) });
    graph.remove(gone.id);
    graph.pageSize = 100;
    const link = `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=0`;
    const page = await clientOver(graph).mailDeltaPage({ folderId: 'inbox', link, pageSize: 100 });
    expect(page.items.map((i) => [i.id, i.categories, i.isDraft])).toEqual([[keep.id, ['A'], false], [draft.id, [], true]]);
    expect(decodeURIComponent(page.deltaLink!)).toContain('$deltatoken=');
  });
});
