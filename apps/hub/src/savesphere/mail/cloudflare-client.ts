/**
 * A small Cloudflare REST client for the `save@` mail Worker deploy (32-SS3, Milestone 906, PD-192). `fetch` only (no SDK, no wrangler), and it speaks to ONE host:
 * `https://api.cloudflare.com/client/v4`, built from fixed path segments, with redirects refused. The API token lives in this object's closure for the one deploy request: it is sent
 * only as the `Authorization` header to that host and is never part of a URL, a log line, an error or a returned value. Every failure is a `CloudflareError` of a closed kind; a Cloudflare
 * message is never copied into it (messages can echo request content).
 */
export const CLOUDFLARE_API_ORIGIN = 'https://api.cloudflare.com';
export const CLOUDFLARE_API_BASE = `${CLOUDFLARE_API_ORIGIN}/client/v4`;
/** The Workers runtime date the uploaded module is pinned to. */
export const CLOUDFLARE_COMPATIBILITY_DATE = '2026-11-01';

const CALL_TIMEOUT_MS = 30_000;
const RESPONSE_CAP_BYTES = 1024 * 1024;
const RULE_PAGE_SIZE = 50;
const RULE_PAGE_LIMIT = 10;

export type CloudflareErrorKind = 'unauthorized' | 'forbidden' | 'not-found' | 'rate-limited' | 'unavailable' | 'refused';

export class CloudflareError extends Error {
  constructor(readonly kind: CloudflareErrorKind, readonly status: number | null) {
    super(`Cloudflare call failed (${kind}${status === null ? '' : `, ${status}`}).`);
    this.name = 'CloudflareError';
  }
}

export type CloudflareFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface CloudflareZone { zoneId: string; accountId: string }
export interface CloudflareRule { id: string }

export interface WorkerBinding { name: string; text: string }
export interface WorkerUpload {
  scriptName: string;
  /** The module text, uploaded as `index.js`. */
  moduleSource: string;
  /** Plain-text bindings. Secret bindings of earlier uploads are kept (`keep_bindings`), so the token is set separately and survives a re-upload. */
  bindings: readonly WorkerBinding[];
}

/** The calls the deploy makes. Injectable: specs implement it with a fake. */
export interface CloudflareClient {
  /** The zone named `domain` and its account, or `null` when the token sees no such zone. */
  findZone(domain: string): Promise<CloudflareZone | null>;
  /** Whether Email Routing is enabled on the zone (never changes it). */
  emailRoutingEnabled(zoneId: string): Promise<boolean>;
  uploadWorker(accountId: string, upload: WorkerUpload): Promise<void>;
  putWorkerSecret(accountId: string, scriptName: string, name: string, value: string): Promise<void>;
  /** The rule that matches `address` (a literal `to` matcher), if any. */
  findRule(zoneId: string, address: string): Promise<CloudflareRule | null>;
  createRule(zoneId: string, address: string, scriptName: string): Promise<void>;
  updateRule(zoneId: string, ruleId: string, address: string, scriptName: string): Promise<void>;
}

export type CloudflareClientFactory = (apiToken: string) => CloudflareClient;

export interface CloudflareClientOptions {
  /** A fake `fetch` for specs. */
  fetch?: CloudflareFetch;
  timeoutMs?: number;
}

const kindOf = (status: number): CloudflareErrorKind =>
  status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : status === 404 ? 'not-found' : status === 429 ? 'rate-limited' : status >= 500 ? 'unavailable' : 'refused';

const segment = (value: string): string => encodeURIComponent(value);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A response body as JSON, read at most 1 MiB. Anything else (not JSON, too large) is `null`: callers treat the shape as unusable. */
async function readJson(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    if (text.length > RESPONSE_CAP_BYTES) return null;
    return JSON.parse(text) as unknown;
  } catch { return null; }
}

export function createCloudflareClient(apiToken: string, options: CloudflareClientOptions = {}): CloudflareClient {
  const doFetch: CloudflareFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;

  async function call(method: 'GET' | 'POST' | 'PUT', path: string, body?: { json: unknown } | { form: FormData }): Promise<unknown> {
    const url = `${CLOUDFLARE_API_BASE}${path}`;
    // Defence in depth: the base is a constant and every dynamic part is encoded, so this can only fail on a programming error.
    if (!url.startsWith(`${CLOUDFLARE_API_BASE}/`) || new URL(url).origin !== CLOUDFLARE_API_ORIGIN) throw new CloudflareError('refused', null);
    const headers: Record<string, string> = { authorization: `Bearer ${apiToken}`, accept: 'application/json' };
    let payload: string | FormData | undefined;
    if (body !== undefined && 'json' in body) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body.json); }
    else if (body !== undefined) payload = body.form;
    let response: Response;
    try {
      response = await doFetch(url, { method, headers, ...(payload === undefined ? {} : { body: payload }), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch { throw new CloudflareError('unavailable', null); }
    const json = await readJson(response);
    if (!response.ok) throw new CloudflareError(kindOf(response.status), response.status);
    if (isRecord(json) && json.success === false) throw new CloudflareError('refused', response.status);
    return json;
  }

  const resultOf = (json: unknown): unknown => (isRecord(json) ? json.result : undefined);
  const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

  const ruleBody = (address: string, scriptName: string): { json: unknown } => ({
    json: { name: `DUDE-DevTools SaveSphere ${address}`, enabled: true, matchers: [{ type: 'literal', field: 'to', value: address }], actions: [{ type: 'worker', value: [scriptName] }] },
  });

  return {
    async findZone(domain) {
      const result = resultOf(await call('GET', `/zones?name=${segment(domain)}&per_page=1`));
      const zone = Array.isArray(result) ? result[0] : undefined;
      if (!isRecord(zone)) return null;
      const zoneId = str(zone.id);
      const accountId = isRecord(zone.account) ? str(zone.account.id) : null;
      if (zoneId === null) return null;
      if (accountId === null) throw new CloudflareError('refused', null);
      return { zoneId, accountId };
    },

    async emailRoutingEnabled(zoneId) {
      const result = resultOf(await call('GET', `/zones/${segment(zoneId)}/email/routing`));
      return isRecord(result) && result.enabled === true;
    },

    async uploadWorker(accountId, upload) {
      const form = new FormData();
      const metadata = {
        main_module: 'index.js',
        compatibility_date: CLOUDFLARE_COMPATIBILITY_DATE,
        bindings: upload.bindings.map((binding) => ({ type: 'plain_text', name: binding.name, text: binding.text })),
        keep_bindings: ['secret_text'],
      };
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      form.append('index.js', new Blob([upload.moduleSource], { type: 'application/javascript+module' }), 'index.js');
      await call('PUT', `/accounts/${segment(accountId)}/workers/scripts/${segment(upload.scriptName)}`, { form });
    },

    async putWorkerSecret(accountId, scriptName, name, value) {
      await call('PUT', `/accounts/${segment(accountId)}/workers/scripts/${segment(scriptName)}/secrets`, { json: { name, text: value, type: 'secret_text' } });
    },

    async findRule(zoneId, address) {
      const wanted = address.toLowerCase();
      for (let page = 1; page <= RULE_PAGE_LIMIT; page += 1) {
        const json = await call('GET', `/zones/${segment(zoneId)}/email/routing/rules?per_page=${RULE_PAGE_SIZE}&page=${page}`);
        const rules = resultOf(json);
        if (!Array.isArray(rules)) return null;
        for (const rule of rules) {
          if (!isRecord(rule) || !Array.isArray(rule.matchers)) continue;
          const matches = rule.matchers.some((m) => isRecord(m) && m.type === 'literal' && m.field === 'to' && typeof m.value === 'string' && m.value.toLowerCase() === wanted);
          const id = str(rule.id ?? rule.tag);
          if (matches && id !== null) return { id };
        }
        const info = isRecord(json) && isRecord(json.result_info) ? json.result_info : undefined;
        const pages = info !== undefined && typeof info.total_pages === 'number' ? info.total_pages : page;
        if (page >= pages || rules.length < RULE_PAGE_SIZE) return null;
      }
      return null;
    },

    async createRule(zoneId, address, scriptName) {
      await call('POST', `/zones/${segment(zoneId)}/email/routing/rules`, ruleBody(address, scriptName));
    },

    async updateRule(zoneId, ruleId, address, scriptName) {
      await call('PUT', `/zones/${segment(zoneId)}/email/routing/rules/${segment(ruleId)}`, ruleBody(address, scriptName));
    },
  };
}
