import { createHash, X509Certificate } from 'node:crypto';
import https from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import type { HubRequest, HubResponse, HubTransport } from '@dude-devtools/api-client';
import { isPublicCaDomain } from '@dude-devtools/contracts/hub';

export const HUB_REQUEST_TIMEOUT_MS = 15_000;
export const HUB_MAX_RESPONSE_BYTES = 1024 * 1024;
/**
 * Cap for a `responseType: 'bytes'` answer (Milestone 849, the standby object route). The puller asks for pieces of at most
 * `STANDBY_RANGE_BYTES` (8 MiB), so this bounds memory per request; a JSON error envelope still has the JSON cap.
 */
export const HUB_MAX_BYTES_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Error `code` set when the presented certificate's SPKI is not one of the pins. */
export const PIN_MISMATCH_CODE = 'DUDE_PIN_MISMATCH';
/** Error `code` set when a public-CA connection is refused BEFORE any socket opens (host is not the one trusted domain, not a public DNS name). */
export const TRUST_ORIGIN_REFUSED_CODE = 'DUDE_TRUST_ORIGIN_REFUSED';

/** base64url SHA-256 of the DER SubjectPublicKeyInfo of a certificate (DER bytes or PEM text). */
export function spkiSha256Of(cert: Uint8Array | string): string {
  const x509 = new X509Certificate(typeof cert === 'string' ? cert : Buffer.from(cert));
  const der = x509.publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('base64url');
}

export interface PublicCaTestSeam { readonly roots: readonly string[]; readonly dialAddress?: string }

export interface PinnedTarget {
  host: string;
  port: number;
  /** Unused for verification (the SPKI pin is the only identity check); callers may still pass it. */
  ca?: readonly string[];
  /** Accepted SPKI pins (base64url SHA-256). */
  pins: readonly string[];
  /** Called with the SPKI of every certificate that passed the pin check (before any byte is written). */
  onPeerSpki?: (spki: string) => void;
  /**
   * Public-name mode ("Test from this device"): when the SPKI is not pinned, still accept a certificate that Node's ordinary
   * validation accepts (system CA chain AND hostname/IP match via the default `checkServerIdentity`). Never disables verification:
   * a peer that is neither pinned nor system-trusted is refused with `PIN_MISMATCH_CODE`. `onPeerSpki` fires only for pin matches.
   */
  allowSystemTrust?: boolean;
  /**
   * How the peer is verified (Milestone 838). `pinned` (default, the only mode before 838): SPKI pin only. `public-ca`: ordinary chain validation against
   * the public root store AND host name match for `trustedDomain` (which must equal `host`); `pins`, `ca` and `allowSystemTrust` are IGNORED, so nothing the
   * Hub sends (pins, certificates) can widen what is accepted.
   */
  trust?: 'pinned' | 'public-ca';
  /** `public-ca` only: the single domain whose CA-validated certificate is accepted; the connection host must equal it exactly. */
  trustedDomain?: string;
  /**
   * TEST SEAM ONLY. `roots` (PEM) replace the default root store for a `public-ca` target, so a spec can run a real TLS server whose chain ends in a
   * throwaway CA; `dialAddress` connects to that IP while SNI and the host name check still use the trusted domain. Verification is never disabled by it.
   * Production code never sets it and no value from the Hub or the store is ever copied into it (`trust.ts` builds targets without it;
   * `public-ca-trust.spec.ts` scans the sources for any other user).
   */
  publicCaTestSeam?: PublicCaTestSeam;
  /** Overrides the default request timeout (`createPinnedTransport`'s explicit argument still wins). */
  timeoutMs?: number;
  /** Overrides `HUB_MAX_RESPONSE_BYTES` for `createPinnedTransport`. */
  maxResponseBytes?: number;
  /** Overrides `HUB_MAX_BYTES_RESPONSE_BYTES` (a 2xx `responseType: 'bytes'` body) for `createPinnedTransport`. */
  maxBytesResponseBytes?: number;
}

export const unbracketHost = (host: string): string => (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host);

export class HubTransportError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'HubTransportError';
  }
}

/**
 * Opens a TLS socket whose ONLY identity check is the SPKI pin. Chain and hostname verification are off (the Hub's
 * certificate is self-signed and some TLS stacks, e.g. BoringSSL in Electron-as-Node, refuse it as a trust anchor); the
 * leaf's SPKI is compared against `target.pins` on `secureConnect`, and the socket is only handed to the caller after
 * that passes, so no application byte can reach an unverified peer.
 */
export function connectPinned(target: PinnedTarget, timeoutMs = HUB_REQUEST_TIMEOUT_MS): Promise<TLSSocket> {
  if (target.trust === 'public-ca') return connectPublicCa(target, timeoutMs);
  return new Promise<TLSSocket>((resolve, reject) => {
    const host = unbracketHost(target.host);
    let settled = false;
    const finish = (socket: TLSSocket | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { socket?.destroy(); reject(error); } else if (socket) { socket.setTimeout(0); resolve(socket); }
    };
    const socket = tlsConnect({
      host, port: target.port,
      // SNI must be a DNS name; never an IP literal.
      servername: isIP(host) === 0 ? host : '',
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1'],
    });
    const timer = setTimeout(() => finish(socket, new HubTransportError('timeout', 'The Hub did not answer in time.')), timeoutMs);
    socket.once('error', (error) => finish(socket, error));
    socket.once('secureConnect', () => {
      let spki: string;
      try {
        spki = spkiSha256Of(socket.getPeerCertificate().raw);
      } catch {
        finish(socket, Object.assign(new Error('The Hub certificate could not be read.'), { code: PIN_MISMATCH_CODE }));
        return;
      }
      const pinned = target.pins.includes(spki);
      // `authorized` is Node's own verdict (default CA store, chain and hostname/IP identity) even with rejectUnauthorized off.
      if (!pinned && !(target.allowSystemTrust === true && socket.authorized)) {
        finish(socket, Object.assign(new Error('The Hub certificate does not match the pinned key.'), { code: PIN_MISMATCH_CODE }));
        return;
      }
      try {
        if (pinned) target.onPeerSpki?.(spki);
      } catch (error) {
        finish(socket, error instanceof Error ? error : new Error(String(error)));
        return;
      }
      finish(socket);
    });
  });
}

/**
 * `public-ca` trust (Milestone 838, PD-143): the Hub is reached through a public name (the Cloudflare edge) whose certificate DUDE-DevTools does not control, so
 * there is no pin. Node's own validation decides: `rejectUnauthorized: true` against the default public root store (or the test seam's roots), SNI and the
 * default `checkServerIdentity` host check for the one trusted domain. Self-signed, expired, wrong-host and unknown-issuer certificates are refused by Node
 * before `secureConnect`; the post-handshake re-check below is defense in depth. The host must equal `trustedDomain` BEFORE a socket opens, so a redirect
 * target, an IP literal or an origin from stored data cannot be dialled in this mode. No application byte is written before the socket is handed back.
 */
function connectPublicCa(target: PinnedTarget, timeoutMs: number): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    const host = unbracketHost(target.host).toLowerCase();
    const domain = target.trustedDomain;
    if (domain === undefined || !isPublicCaDomain(domain) || host !== domain) {
      reject(Object.assign(new Error('The public-certificate connection is only allowed to the one trusted domain.'), { code: TRUST_ORIGIN_REFUSED_CODE }));
      return;
    }
    let settled = false;
    const finish = (socket: TLSSocket | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { socket?.destroy(); reject(error); } else if (socket) { socket.setTimeout(0); resolve(socket); }
    };
    const socket = tlsConnect({
      host: target.publicCaTestSeam?.dialAddress ?? host, port: target.port, servername: host,
      rejectUnauthorized: true,
      ALPNProtocols: ['http/1.1'],
      ...(target.publicCaTestSeam !== undefined ? { ca: [...target.publicCaTestSeam.roots] } : {}),
    });
    const timer = setTimeout(() => finish(socket, new HubTransportError('timeout', 'The Hub did not answer in time.')), timeoutMs);
    socket.once('error', (error) => finish(socket, error));
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      const mismatch = socket.authorized !== true || checkServerIdentity(host, cert) !== undefined;
      if (mismatch) {
        finish(socket, Object.assign(new Error('The Hub certificate is not a valid public certificate for the trusted domain.'), { code: PIN_MISMATCH_CODE }));
        return;
      }
      finish(socket);
    });
  });
}

/**
 * Connection options shared by the HTTPS transport and the WebSocket client (`ws` forwards them to `https.request`).
 * `createConnection` hands the request an already pin-verified socket (async callback form). Do NOT combine with
 * `agent: false`: Node then ignores `createConnection`.
 */
export function pinnedConnectOptions(target: PinnedTarget, timeoutMs = HUB_REQUEST_TIMEOUT_MS): {
  createConnection: (options: unknown, cb: (error: Error | null, socket: Duplex) => void) => undefined;
} {
  return {
    createConnection: (_options, cb) => {
      connectPinned(target, timeoutMs).then((socket) => cb(null, socket), (error: Error) => cb(error, undefined as never));
      return undefined;
    },
  };
}

/**
 * A `HubTransport` over node:https with certificate pinning, a 15 s timeout, a 1 MiB cap and JSON bodies. `responseType: 'bytes'`
 * (Milestone 849) returns a 2xx body as a `Uint8Array` of exactly the received bytes (cap `HUB_MAX_BYTES_RESPONSE_BYTES`, any content type);
 * a non-2xx answer is still parsed as a JSON error envelope under the JSON cap.
 */
export function createPinnedTransport(target: PinnedTarget, timeoutMs = target.timeoutMs ?? HUB_REQUEST_TIMEOUT_MS): HubTransport {
  const maxBytes = target.maxResponseBytes ?? HUB_MAX_RESPONSE_BYTES;
  const maxBinaryBytes = target.maxBytesResponseBytes ?? HUB_MAX_BYTES_RESPONSE_BYTES;
  const conn = pinnedConnectOptions(target, timeoutMs);
  const host = unbracketHost(target.host);
  return {
    request: (req: HubRequest): Promise<HubResponse> =>
      new Promise<HubResponse>((resolve, reject) => {
        const payload = req.rawBody !== undefined ? Buffer.from(req.rawBody.buffer, req.rawBody.byteOffset, req.rawBody.byteLength) : req.body === undefined ? undefined : Buffer.from(JSON.stringify(req.body), 'utf8');
        const wantsBytes = req.responseType === 'bytes';
        const headers: Record<string, string> = { accept: wantsBytes ? 'application/octet-stream, application/json' : 'application/json', ...req.headers };
        if (payload) { if (req.rawBody === undefined) headers['content-type'] = 'application/json'; headers['content-length'] = String(payload.length); }
        const request = https.request(
          { host, port: target.port, method: req.method, path: req.path, headers, ...conn },
          (res) => {
            const status = res.statusCode ?? 0;
            const binary = wantsBytes && status >= 200 && status < 300;
            const cap = binary ? maxBinaryBytes : maxBytes;
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (size > cap) { request.destroy(new HubTransportError('too-large', 'The Hub response is too large.')); return; }
              chunks.push(chunk);
            });
            res.on('error', reject);
            res.on('end', () => {
              const out: Record<string, string> = {};
              for (const [k, v] of Object.entries(res.headers)) {
                if (typeof v === 'string') out[k] = v;
                else if (Array.isArray(v)) out[k] = v.join('\n'); // set-cookie: one cookie per line
              }
              if (binary) {
                const all = Buffer.concat(chunks);
                // A plain Uint8Array view over exactly the received bytes (no copy; `byteLength` is the body length).
                resolve({ status, headers: out, body: new Uint8Array(all.buffer, all.byteOffset, all.byteLength) });
                return;
              }
              const text = Buffer.concat(chunks).toString('utf8');
              const type = String(res.headers['content-type'] ?? '');
              let body: unknown = null;
              if (text.length > 0) {
                if (!/^application\/json\b/i.test(type)) { reject(new HubTransportError('not-json', 'The Hub returned a non-JSON response.')); return; }
                try { body = JSON.parse(text); } catch { reject(new HubTransportError('not-json', 'The Hub returned invalid JSON.')); return; }
              }
              resolve({ status, headers: out, body });
            });
          },
        );
        request.setTimeout(timeoutMs, () => request.destroy(new HubTransportError('timeout', 'The Hub did not answer in time.')));
        request.on('error', reject);
        request.end(payload);
      }),
  };
}
