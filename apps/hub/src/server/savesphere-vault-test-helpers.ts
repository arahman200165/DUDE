import https from 'node:https';
import { createHubClient } from '@dude-devtools/api-client';
import type { HubClient, HubRequest, HubResponse, HubTransport } from '@dude-devtools/api-client';
import { PASSWORD } from './auth-test-helpers.js';
import type { ApiResult, Signed } from './auth-test-helpers.js';
import { enrolled, newDevice } from './device-test-helpers.js';
import { startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/** Shared by the vault route specs (Milestone 883): a real Hub over a real savesphere.db with the vault service on an in-memory machine key store. */
export const V = '/savesphere/vault';
export const OWNER_PASSWORD = PASSWORD;

export const startVaultHub = (): Promise<UploadHub> =>
  startUploadHub({ saveSphere: true, rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 }, read: { perMinute: 6_000_000, burst: 1_000_000 } } });

/** The owner (cookie plus CSRF) calling a route. */
export const asOwner = (hub: UploadHub, method: string, path: string, body?: unknown, who: Signed = hub.owner): Promise<ApiResult> =>
  hub.call(method, path, { cookie: who.cookie, csrf: who.csrf, ...(body === undefined ? {} : { body }) });

/** A bearer (device token, vault token or any other) calling a route like a non-browser client. */
export const asBearer = (hub: UploadHub, bearer: string, method: string, path: string, body?: unknown): Promise<ApiResult> =>
  hub.call(method, path, { bearer, noOrigin: true, ...(body === undefined ? {} : { body }) });

export interface VaultDevice { id: string; token: string }

/** An enrolled device with a live `ddt_` token. */
export async function vaultDevice(hub: UploadHub, platform = 'android'): Promise<VaultDevice> {
  const sim = newDevice();
  const { token } = await enrolled(hub, hub.owner, sim, { platform });
  return { id: sim.deviceId, token };
}

/** Mints the Android vault token through the route (the device token plus the owner password). */
export async function mintVaultToken(hub: UploadHub, device: VaultDevice, ttlSeconds?: number, password = OWNER_PASSWORD): Promise<{ token: string; res: ApiResult }> {
  const res = await asBearer(hub, device.token, 'POST', `${V}/token`, { password, ...(ttlSeconds === undefined ? {} : { ttlSeconds }) });
  if (res.status !== 200) throw new Error(`mint failed: ${res.status} ${res.raw.body}`);
  return { token: res.json.token as string, res };
}

/** A transport with no cookie and no Origin (the Android app and the desktop): the client puts the bearer on each request. */
export function bearerTransport(hub: UploadHub): HubTransport {
  return {
    request: (req: HubRequest): Promise<HubResponse> => new Promise((resolve, reject) => {
      const headers: Record<string, string> = { host: `localhost:${hub.hub.port}`, ...req.headers };
      const payload = req.body === undefined ? undefined : Buffer.from(JSON.stringify(req.body));
      if (payload !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = String(payload.length); }
      const r = https.request({ host: '127.0.0.1', port: hub.hub.port, path: req.path, method: req.method, ca: hub.hub.tls.certPem, headers, servername: 'localhost' }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          const body = Buffer.concat(parts);
          const flat: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') flat[k] = v;
          resolve({ status: res.statusCode ?? 0, headers: flat, body: body.length === 0 ? undefined : (JSON.parse(body.toString('utf8')) as unknown) });
        });
      });
      r.on('error', reject);
      r.end(payload);
    }),
  };
}

export const bearerClient = (hub: UploadHub): HubClient => createHubClient(bearerTransport(hub), { clientProtocol: 1, minHubProtocol: 1 });

export const cacheControl = (res: ApiResult): string | undefined => {
  const value = res.raw.headers['cache-control'];
  return Array.isArray(value) ? value.join(',') : value;
};
export const reasonOf = (res: ApiResult): unknown => (res.json as { error?: { reason?: string } }).error?.reason;
export const codeOf = (res: ApiResult): unknown => (res.json as { error?: { code?: string } }).error?.code;
export const auditRows = (hub: UploadHub, like: string): Array<{ event: string; outcome: string; actor_kind: string; actor_id: string | null; detail_json: string }> =>
  hub.hub.hub.db.prepare('SELECT event, outcome, actor_kind, actor_id, detail_json FROM audit_events WHERE event LIKE ? ORDER BY seq').all(like) as never;
