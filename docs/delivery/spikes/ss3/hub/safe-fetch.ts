/**
 * SPIKE (32-SS3, proof 1): a prototype SSRF-safe fetcher implementing PD-190.
 *
 * It imports the existing S3 endpoint guard by relative path (never copied) and adds only what the guard lacks
 * (see `extraClassify` and RESULTS.md "gaps"). Not production code.
 */
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { classifyAddress } from '../../../../../apps/hub/src/backup/destinations/s3/endpoint-guard.ts';
import { guardedLookupResolveAll } from './resolve.ts';
import type { ResolveAll } from '../../../../../apps/hub/src/backup/destinations/s3/endpoint-guard.ts';

export type FetchKind = 'html' | 'image' | 'icon';
export const BODY_CAPS: Record<FetchKind, number> = { html: 5 * 1024 * 1024, image: 5 * 1024 * 1024, icon: 512 * 1024 };
export const DEFAULT_PORTS = [80, 443];
export const MAX_REDIRECTS = 5;
export const TOTAL_TIMEOUT_MS = 10_000;
export const GENERIC_UA = 'Mozilla/5.0 (compatible; DUDE-Fetcher/1.0)';

export type BlockReason =
  | 'scheme' | 'port' | 'userinfo' | 'host-name' | 'address' | 'dns' | 'too-many-redirects' | 'bad-redirect'
  | 'too-large' | 'timeout' | 'content-encoding' | 'network';

export class SafeFetchError extends Error {
  constructor(readonly reason: BlockReason, message: string) {
    super(message);
    this.name = 'SafeFetchError';
  }
}

export interface TestOnlyOptions {
  /** Extra allowed ports (the local test server's). Never set in production. */
  ports?: number[];
  /** Treat private/loopback as public (only for the real-socket pinning proof). */
  allowPrivate?: boolean;
  /** After the policy check passed on `checked`, actually connect somewhere else (a local server). The checked address is still reported. */
  connectOverride?: (checked: string, port: number) => { address: string; port: number };
}

export interface SafeFetchOptions {
  kind?: FetchKind;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  resolveAll?: ResolveAll;
  onBlocked?: (event: { reason: BlockReason; host: string; hop: number }) => void;
  /** Called with the address the socket was pinned to (proof hook). */
  onPinned?: (event: { host: string; address: string; hop: number }) => void;
  testOnly?: TestOnlyOptions;
}

export interface SafeFetchResult {
  status: number;
  finalUrl: string;
  contentType: string | null;
  body: Buffer;
  redirects: number;
}

/**
 * Gaps in `classifyAddress` found by the matrix (RESULTS.md): 6to4 (2002::/16) and Teredo (2001::/32) embed an IPv4 address,
 * SIIT `::ffff:0:a.b.c.d`, deprecated site-local fec0::/10, the discard prefix 100::/64 and 64:ff9b:1::/48 are `public` there.
 * The fetcher refuses all of them. Returns a class or null when the guard's answer stands.
 */
function ipv6Groups(address: string): number[] | null {
  // Node's own parser via URL normalisation: [addr] -> canonical compressed form; expand ourselves.
  let host: string;
  try { host = new URL(`http://[${address}]/`).hostname.slice(1, -1); } catch { return null; }
  const halves = host.split('::');
  const head = halves[0] === '' ? [] : (halves[0] as string).split(':');
  const rest = halves.length === 2 ? (halves[1] === '' ? [] : (halves[1] as string).split(':')) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...rest].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : null;
}

export function extraClassify(address: string): 'forbidden' | null {
  const bare = address.replace(/^\[|\]$/g, '');
  if (isIP(bare) !== 6) return null;
  const g = ipv6Groups(bare);
  if (g === null) return 'forbidden';
  const [g0, g1, g2, g3, g4, g5] = g as [number, number, number, number, number, number, number, number];
  if (g0 === 0x2002) return 'forbidden'; // 6to4 embeds an IPv4 address in bits 16..48
  if (g0 === 0x2001 && g1 === 0) return 'forbidden'; // Teredo 2001::/32
  if ((g0 & 0xffc0) === 0xfec0) return 'forbidden'; // site-local fec0::/10
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return 'forbidden'; // discard 100::/64
  if (g0 === 0x64 && g1 === 0xff9b && (g2 !== 0 || g3 !== 0 || g4 !== 0 || g5 !== 0)) return 'forbidden'; // 64:ff9b:1::/48 local-use NAT64
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return 'forbidden'; // SIIT ::ffff:0:a.b.c.d
  return null;
}

export function isPublicAddress(address: string, testOnly?: TestOnlyOptions): boolean {
  const klass = classifyAddress(address);
  if (testOnly?.allowPrivate === true && klass === 'private') return true;
  if (klass !== 'public') return false;
  return extraClassify(address) === null;
}

function hostLooksLocal(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.localdomain') || h === 'metadata.google.internal';
}

interface Checked {
  url: URL;
  address: LookupAddress;
  port: number;
}

async function checkUrl(url: URL, hop: number, options: SafeFetchOptions, deadline: number): Promise<Checked> {
  const block = (reason: BlockReason, message: string): never => {
    options.onBlocked?.({ reason, host: url.hostname, hop });
    throw new SafeFetchError(reason, message);
  };
  if (url.protocol !== 'http:' && url.protocol !== 'https:') block('scheme', 'Only http and https are allowed.');
  if (url.username !== '' || url.password !== '') block('userinfo', 'URLs with credentials are refused.');
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  const allowed = [...DEFAULT_PORTS, ...(options.testOnly?.ports ?? [])];
  if (!allowed.includes(port)) block('port', 'Only ports 80 and 443 are allowed.');
  const bare = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(bare) !== 0) {
    // WHATWG URL already normalised decimal/octal/hex IPv4 literals to dotted decimal.
    if (!isPublicAddress(bare, options.testOnly)) block('address', 'The address is not public.');
    return { url, address: { address: bare, family: isIP(bare) }, port };
  }
  if (hostLooksLocal(bare) && options.testOnly?.allowPrivate !== true) block('host-name', 'A local host name is refused.');
  const resolveAll = options.resolveAll ?? guardedLookupResolveAll;
  let addresses: LookupAddress[];
  try {
    const remaining = Math.max(1, deadline - Date.now());
    addresses = await Promise.race([
      resolveAll(bare),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('dns-timeout')), remaining).unref()),
    ]);
  } catch {
    return block('dns', 'The host did not resolve.');
  }
  if (addresses.length === 0) block('dns', 'The host did not resolve.');
  for (const entry of addresses) {
    if (!isPublicAddress(entry.address, options.testOnly)) block('address', 'The host resolves to a non-public address.');
  }
  return { url, address: addresses[0] as LookupAddress, port };
}

function request(checked: Checked, options: SafeFetchOptions, hop: number, cap: number, deadline: number, signalDestroy: { fn: (() => void) | null }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const { url, address, port } = checked;
  const override = options.testOnly?.connectOverride?.(address.address, port);
  options.onPinned?.({ host: url.hostname, address: address.address, hop });
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: override?.port ?? port,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        agent: false, // no keep-alive pooling, no shared state between fetches
        servername: isIP(url.hostname.replace(/^\[|\]$/g, '')) === 0 ? url.hostname : undefined,
        // The connection goes to the address that was CHECKED; the name is never resolved again.
        lookup: (_host, lookupOptions, callback) => {
          const target = override?.address ?? address.address;
          const family = isIP(target);
          if ((lookupOptions as { all?: boolean }).all === true) (callback as unknown as (e: Error | null, a: LookupAddress[]) => void)(null, [{ address: target, family }]);
          else callback(null, target, family);
        },
        headers: { 'User-Agent': GENERIC_UA, Accept: '*/*', 'Accept-Encoding': 'identity', Connection: 'close' }, // no Cookie, no Authorization
      } as http.RequestOptions,
      (res) => {
        const declared = Number(res.headers['content-length']);
        const encoding = (res.headers['content-encoding'] ?? 'identity').toString().toLowerCase();
        if (encoding !== 'identity') {
          res.destroy();
          options.onBlocked?.({ reason: 'content-encoding', host: url.hostname, hop });
          reject(new SafeFetchError('content-encoding', 'A compressed response was refused (identity requested).'));
          return;
        }
        if (Number.isFinite(declared) && declared > cap) {
          res.destroy();
          options.onBlocked?.({ reason: 'too-large', host: url.hostname, hop });
          reject(new SafeFetchError('too-large', 'The declared body exceeds the cap.'));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > cap) {
            res.destroy();
            req.destroy();
            options.onBlocked?.({ reason: 'too-large', host: url.hostname, hop });
            reject(new SafeFetchError('too-large', 'The body exceeds the cap.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', () => reject(new SafeFetchError('network', 'The response failed.')));
        res.on('close', () => { if (!res.complete) reject(new SafeFetchError('network', 'The response was cut.')); });
      },
    );
    signalDestroy.fn = () => req.destroy();
    req.on('error', (error) => reject(error instanceof SafeFetchError ? error : new SafeFetchError('network', 'The request failed.')));
    req.end();
    void deadline;
  });
}

export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const kind = options.kind ?? 'html';
  const cap = options.maxBytes ?? BODY_CAPS[kind];
  const total = options.timeoutMs ?? TOTAL_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const deadline = Date.now() + total;
  const destroyer: { fn: (() => void) | null } = { fn: null };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      destroyer.fn?.();
      options.onBlocked?.({ reason: 'timeout', host: '', hop: -1 });
      reject(new SafeFetchError('timeout', 'The fetch exceeded its total time limit.'));
    }, total);
  });
  const run = async (): Promise<SafeFetchResult> => {
    let current: URL;
    try { current = new URL(rawUrl); } catch { throw new SafeFetchError('bad-redirect', 'The URL is invalid.'); }
    for (let hop = 0; ; hop++) {
      const checked = await checkUrl(current, hop, options, deadline);
      const response = await request(checked, options, hop, cap, deadline, destroyer);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.location;
        if (typeof location !== 'string' || location === '') throw new SafeFetchError('bad-redirect', 'A redirect had no Location.');
        if (hop >= maxRedirects) {
          options.onBlocked?.({ reason: 'too-many-redirects', host: current.hostname, hop });
          throw new SafeFetchError('too-many-redirects', 'Too many redirects.');
        }
        try { current = new URL(location, current); } catch { throw new SafeFetchError('bad-redirect', 'A redirect Location was invalid.'); }
        continue;
      }
      return { status: response.status, finalUrl: current.href, contentType: (response.headers['content-type'] as string | undefined) ?? null, body: response.body, redirects: hop };
    }
  };
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    destroyer.fn?.();
  }
}
