// Pure builders for the Cloudflare REST requests that deploy the save@ Email Worker. No I/O here: every builder returns
// {method, url, headers, body} where body is {kind:'json', json} | {kind:'multipart', parts:[...]} so tests and --dry-run can inspect it.
// Auth token is passed in `token` and only ever placed in the Authorization header; redact() masks it for printing.
export const CF_API = 'https://api.cloudflare.com/client/v4';
export const COMPAT_DATE = '2026-11-01';

/** Permission groups the owner's scoped API token needs (names as shown in the API docs "Accepted Permissions"). */
export const REQUIRED_PERMISSIONS = [
  { scope: 'Account (this account only)', apiName: 'Workers Scripts Write', dashboardName: 'Workers Scripts: Edit', why: 'PUT script + PUT secret' },
  { scope: 'Zone (the one zone only)', apiName: 'Email Routing Rules Write', dashboardName: 'Email Routing Rules: Edit', why: 'POST/PUT routing rule' },
  { scope: 'Zone (the one zone only)', apiName: 'Zone Zone Read', dashboardName: 'Zone: Read', why: 'GET /zones?name= to resolve the zone id' },
  { scope: 'Zone (the one zone only)', apiName: 'Zone Settings Read', dashboardName: 'Zone Settings: Read', why: 'GET /zones/{id}/email/routing to confirm Email Routing is enabled' },
  { scope: 'Zone (the one zone only)', apiName: 'Email Routing Rules Read (UNVERIFIED name)', dashboardName: 'Email Routing Rules: Read', why: 'GET rules (idempotent re-run); the list endpoint docs name only "Email Routing Account Rules Read"' },
];

const auth = (token) => ({ authorization: `Bearer ${token}` });

export const buildListZones = ({ token, domain }) => ({ method: 'GET', url: `${CF_API}/zones?name=${encodeURIComponent(domain)}&per_page=1`, headers: auth(token), body: null });
export const buildGetEmailRouting = ({ token, zoneId }) => ({ method: 'GET', url: `${CF_API}/zones/${zoneId}/email/routing`, headers: auth(token), body: null });
export const buildListRules = ({ token, zoneId }) => ({ method: 'GET', url: `${CF_API}/zones/${zoneId}/email/routing/rules?per_page=50`, headers: auth(token), body: null });

/** ES-module Worker upload: multipart/form-data with a JSON `metadata` part (main_module) and the module as a file part. */
export function buildUploadWorker({ token, accountId, scriptName, moduleSource, ingestUrl, onFailure = 'retry', fallbackAddress }) {
  const bindings = [{ type: 'plain_text', name: 'INGEST_URL', text: ingestUrl }, { type: 'plain_text', name: 'ON_FAILURE', text: onFailure }];
  if (fallbackAddress) bindings.push({ type: 'plain_text', name: 'FALLBACK_ADDRESS', text: fallbackAddress });
  const metadata = { main_module: 'email-worker.mjs', compatibility_date: COMPAT_DATE, bindings, keep_bindings: ['secret_text'] }; // keep INGEST_TOKEN across re-deploys
  return {
    method: 'PUT', url: `${CF_API}/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}`, headers: auth(token),
    body: { kind: 'multipart', parts: [
      { name: 'metadata', contentType: 'application/json', filename: null, content: JSON.stringify(metadata) },
      { name: 'email-worker.mjs', contentType: 'application/javascript+module', filename: 'email-worker.mjs', content: moduleSource },
    ] },
  };
}

/** The ingest:mail token is written as a secret_text binding (never plain_text, never in the script). */
export const buildPutSecret = ({ token, accountId, scriptName, secretValue }) => ({
  method: 'PUT', url: `${CF_API}/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/secrets`, headers: { ...auth(token), 'content-type': 'application/json' },
  body: { kind: 'json', json: { name: 'INGEST_TOKEN', text: secretValue, type: 'secret_text' }, secretPaths: ['text'] },
});

/** Email Routing rule: one literal matcher on `to`, one action type `worker` with the script name. */
export const buildCreateRule = ({ token, zoneId, address, scriptName }) => ({
  method: 'POST', url: `${CF_API}/zones/${zoneId}/email/routing/rules`, headers: { ...auth(token), 'content-type': 'application/json' },
  body: { kind: 'json', json: { name: `DUDE SaveSphere ${address}`, enabled: true, matchers: [{ type: 'literal', field: 'to', value: address }], actions: [{ type: 'worker', value: [scriptName] }] } },
});
export const buildUpdateRule = ({ token, zoneId, ruleId, address, scriptName }) => ({ ...buildCreateRule({ token, zoneId, address, scriptName }), method: 'PUT', url: `${CF_API}/zones/${zoneId}/email/routing/rules/${ruleId}` });

/** Printable form of a request: token and secret values masked, multipart parts summarised. */
export function redact(req) {
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, /^authorization$/i.test(k) ? 'Bearer ***REDACTED***' : v]));
  let body = null;
  if (req.body?.kind === 'json') { const j = structuredClone(req.body.json); for (const p of req.body.secretPaths ?? []) if (p in j) j[p] = '***REDACTED***'; body = j; }
  if (req.body?.kind === 'multipart') body = req.body.parts.map((p) => (p.name === 'metadata' ? { part: p.name, json: JSON.parse(p.content) } : { part: p.name, filename: p.filename, bytes: Buffer.byteLength(p.content), contentType: p.contentType }));
  return { method: req.method, url: req.url, headers, body };
}

/** Convert a built request to fetch() arguments. */
export function toFetchInit(req) {
  let body;
  if (req.body?.kind === 'json') body = JSON.stringify(req.body.json);
  if (req.body?.kind === 'multipart') { body = new FormData(); for (const p of req.body.parts) body.append(p.name, new Blob([p.content], { type: p.contentType }), p.filename ?? undefined); }
  return { method: req.method, headers: req.headers, body };
}
