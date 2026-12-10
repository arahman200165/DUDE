import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_API_BASE, CLOUDFLARE_COMPATIBILITY_DATE, CloudflareError, createCloudflareClient } from './cloudflare-client.js';
import type { CloudflareFetch } from './cloudflare-client.js';

/** The real Cloudflare client against a fake `fetch`: no network. It must speak to api.cloudflare.com only, carry the token only as a bearer header, and turn every failure into a closed kind. */
const TOKEN = 'cfapitoken_0123456789ABCDEFGHIJ';
interface Seen { url: string; init: RequestInit }

function fakeFetch(handler: (seen: Seen) => Response | Promise<Response>): { fetch: CloudflareFetch; seen: Seen[] } {
  const seen: Seen[] = [];
  return { seen, fetch: async (url, init) => { const s = { url, init }; seen.push(s); return handler(s); } };
}
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (result: unknown, extra: Record<string, unknown> = {}): Response => json({ success: true, errors: [], result, ...extra });
const headersOf = (init: RequestInit): Record<string, string> => init.headers as Record<string, string>;

describe('createCloudflareClient', () => {
  it('finds a zone and its account, and reports a missing zone as null', async () => {
    const found = fakeFetch(() => ok([{ id: 'zone1', account: { id: 'acct1', name: 'x' } }]));
    expect(await createCloudflareClient(TOKEN, { fetch: found.fetch }).findZone('example.net')).toEqual({ zoneId: 'zone1', accountId: 'acct1' });
    expect(found.seen[0]!.url).toBe(`${CLOUDFLARE_API_BASE}/zones?name=example.net&per_page=1`);
    expect(found.seen[0]!.init.method).toBe('GET');
    expect(found.seen[0]!.init.redirect).toBe('error');
    expect(found.seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(await createCloudflareClient(TOKEN, { fetch: fakeFetch(() => ok([])).fetch }).findZone('example.net')).toBeNull();
    await expect(createCloudflareClient(TOKEN, { fetch: fakeFetch(() => ok([{ id: 'zone1' }])).fetch }).findZone('example.net')).rejects.toMatchObject({ kind: 'refused' });
  });

  it('reads Email Routing state without ever writing it', async () => {
    const on = fakeFetch(() => ok({ enabled: true, status: 'ready' }));
    expect(await createCloudflareClient(TOKEN, { fetch: on.fetch }).emailRoutingEnabled('zone1')).toBe(true);
    expect(on.seen.map((s) => [s.init.method, s.url])).toEqual([['GET', `${CLOUDFLARE_API_BASE}/zones/zone1/email/routing`]]);
    expect(await createCloudflareClient(TOKEN, { fetch: fakeFetch(() => ok({ enabled: false })).fetch }).emailRoutingEnabled('zone1')).toBe(false);
    expect(await createCloudflareClient(TOKEN, { fetch: fakeFetch(() => ok({})).fetch }).emailRoutingEnabled('zone1')).toBe(false);
  });

  it('uploads the module as multipart with plain-text bindings and keeps secret bindings', async () => {
    const f = fakeFetch(() => ok({}));
    await createCloudflareClient(TOKEN, { fetch: f.fetch }).uploadWorker('acct1', { scriptName: 'my-worker', moduleSource: 'export default { email() {} };', bindings: [{ name: 'HUB_URL', text: 'https://hub.example.net' }] });
    const { url, init } = f.seen[0]!;
    expect([init.method, url]).toEqual(['PUT', `${CLOUDFLARE_API_BASE}/accounts/acct1/workers/scripts/my-worker`]);
    const form = init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(JSON.parse(await (form.get('metadata') as Blob).text())).toEqual({
      main_module: 'index.js', compatibility_date: CLOUDFLARE_COMPATIBILITY_DATE, bindings: [{ type: 'plain_text', name: 'HUB_URL', text: 'https://hub.example.net' }], keep_bindings: ['secret_text'],
    });
    const module = form.get('index.js') as File;
    expect([await module.text(), module.name, module.type]).toEqual(['export default { email() {} };', 'index.js', 'application/javascript+module']);
    expect(headersOf(init)).not.toHaveProperty('content-type');
  });

  it('sets a secret_text secret as JSON', async () => {
    const f = fakeFetch(() => ok({}));
    await createCloudflareClient(TOKEN, { fetch: f.fetch }).putWorkerSecret('acct1', 'my-worker', 'INGEST_TOKEN', 'dit_value');
    expect([f.seen[0]!.init.method, f.seen[0]!.url]).toEqual(['PUT', `${CLOUDFLARE_API_BASE}/accounts/acct1/workers/scripts/my-worker/secrets`]);
    expect(JSON.parse(f.seen[0]!.init.body as string)).toEqual({ name: 'INGEST_TOKEN', text: 'dit_value', type: 'secret_text' });
    expect(headersOf(f.seen[0]!.init)['content-type']).toBe('application/json');
  });

  it('finds a rule by its literal to matcher, case-insensitively, across pages', async () => {
    const other = { id: 'r0', matchers: [{ type: 'literal', field: 'to', value: 'other@example.net' }], actions: [] };
    const page1 = Array.from({ length: 50 }, (_, i) => ({ ...other, id: `p${i}` }));
    const wanted = { id: 'rule-save', matchers: [{ type: 'literal', field: 'to', value: 'Save@Example.net' }], actions: [{ type: 'forward', value: ['x@y.z'] }] };
    const f = fakeFetch(({ url }) => (url.includes('page=1') ? ok(page1, { result_info: { total_pages: 2 } }) : ok([wanted], { result_info: { total_pages: 2 } })));
    const client = createCloudflareClient(TOKEN, { fetch: f.fetch });
    expect(await client.findRule('zone1', 'save@example.net')).toEqual({ id: 'rule-save' });
    expect(f.seen.map((s) => s.url)).toEqual([`${CLOUDFLARE_API_BASE}/zones/zone1/email/routing/rules?per_page=50&page=1`, `${CLOUDFLARE_API_BASE}/zones/zone1/email/routing/rules?per_page=50&page=2`]);
    expect(await createCloudflareClient(TOKEN, { fetch: fakeFetch(() => ok([other])).fetch }).findRule('zone1', 'save@example.net')).toBeNull();
  });

  it('creates and updates the rule with one literal matcher and one worker action', async () => {
    const f = fakeFetch(() => ok({}));
    const client = createCloudflareClient(TOKEN, { fetch: f.fetch });
    await client.createRule('zone1', 'save@example.net', 'my-worker');
    await client.updateRule('zone1', 'rule-1', 'save@example.net', 'my-worker');
    expect(f.seen.map((s) => [s.init.method, s.url])).toEqual([['POST', `${CLOUDFLARE_API_BASE}/zones/zone1/email/routing/rules`], ['PUT', `${CLOUDFLARE_API_BASE}/zones/zone1/email/routing/rules/rule-1`]]);
    for (const s of f.seen) expect(JSON.parse(s.init.body as string)).toEqual({ name: 'DUDE-DevTools SaveSphere save@example.net', enabled: true, matchers: [{ type: 'literal', field: 'to', value: 'save@example.net' }], actions: [{ type: 'worker', value: ['my-worker'] }] });
  });

  it('speaks only to api.cloudflare.com, carries the token only as the bearer header, and cannot be steered by a path-like input', async () => {
    const f = fakeFetch(() => ok([]));
    const client = createCloudflareClient(TOKEN, { fetch: f.fetch });
    await client.findZone('a.example/../../evil?x=1#y');
    await client.emailRoutingEnabled('../../other');
    await client.findRule('z/../..', 'a@b.c').catch(() => undefined);
    await client.putWorkerSecret('a/../b', 'w?x', 'N', 'v').catch(() => undefined);
    expect(f.seen.length).toBe(4);
    for (const { url, init } of f.seen) {
      expect(new URL(url).origin).toBe('https://api.cloudflare.com');
      expect(url.startsWith(`${CLOUDFLARE_API_BASE}/`)).toBe(true);
      expect(new URL(url).pathname.split('/').filter((p) => p === '..' || p === '.')).toEqual([]);
      expect(url).not.toContain(TOKEN);
      expect(headersOf(init).authorization).toBe(`Bearer ${TOKEN}`);
      expect(JSON.stringify(init.body ?? '')).not.toContain(TOKEN);
    }
  });

  it('turns every failure into a closed kind that carries no response text and no token', async () => {
    const kinds: Array<[number, string]> = [[401, 'unauthorized'], [403, 'forbidden'], [404, 'not-found'], [429, 'rate-limited'], [500, 'unavailable'], [503, 'unavailable'], [400, 'refused'], [409, 'refused']];
    for (const [status, kind] of kinds) {
      const client = createCloudflareClient(TOKEN, { fetch: fakeFetch(() => json({ success: false, errors: [{ code: 1, message: `echo ${TOKEN} secret zone` }] }, status)).fetch });
      const error = await client.emailRoutingEnabled('zone1').catch((e: unknown) => e) as CloudflareError;
      expect(error).toBeInstanceOf(CloudflareError);
      expect([error.kind, error.status]).toEqual([kind, status]);
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain('zone');
    }
    const down = createCloudflareClient(TOKEN, { fetch: () => Promise.reject(new TypeError(`connect failed for ${TOKEN}`)) });
    const network = await down.findZone('example.net').catch((e: unknown) => e) as CloudflareError;
    expect([network.kind, network.status, network.message.includes(TOKEN)]).toEqual(['unavailable', null, false]);
    const unsuccessful = createCloudflareClient(TOKEN, { fetch: fakeFetch(() => json({ success: false, result: null })).fetch });
    await expect(unsuccessful.emailRoutingEnabled('zone1')).rejects.toMatchObject({ kind: 'refused' });
    const notJson = createCloudflareClient(TOKEN, { fetch: fakeFetch(() => new Response('<html>', { status: 200 })).fetch });
    expect(await notJson.emailRoutingEnabled('zone1')).toBe(false);
  });
});
