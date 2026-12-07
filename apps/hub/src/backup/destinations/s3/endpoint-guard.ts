import { lookup as dnsLookup } from 'node:dns';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { isIP } from 'node:net';
import { classifyAddress } from '../../../net/safe-fetch/address.js';
import { DestinationError } from '../destination.js';

/**
 * The S3 endpoint SSRF guard (32-SS1, Milestone 848). The endpoint is owner-configured, but a hand-edited `hub.json` or a hostile
 * DNS answer must not turn the Hub into a proxy to the cloud metadata service or the owner's LAN. Three classes of address:
 *
 * - `forbidden`: link-local (169.254.0.0/16, fe80::/10), the metadata addresses outside it (AWS IPv6 `fd00:ec2::/32`, Azure
 *   `168.63.129.16`, Alibaba `100.100.100.200`), the unspecified, multicast and broadcast addresses. NEVER allowed.
 * - `private`: loopback, RFC 1918, CGNAT 100.64.0.0/10, unique-local fc00::/7 and the other special-use ranges. Allowed only when
 *   the owner set `allowPrivateNetwork` (MinIO on the LAN is a real use).
 * - `public`: everything else.
 *
 * The address classification itself lives in `net/safe-fetch/address.ts` (lifted at Milestone 896, where the SSRF-safe fetcher shares it); it is re-exported here so existing callers keep their import.
 * The check runs on the literal address at construction and on EVERY resolution at connect time (`guardedLookup`, pinned into the
 * socket by the transport), so a name that later resolves elsewhere (DNS rebinding) is refused too. Redirects are never followed.
 */
export { classifyAddress } from '../../../net/safe-fetch/address.js';
export type { AddressClass } from '../../../net/safe-fetch/address.js';

export interface EndpointPolicy {
  allowPrivateNetwork: boolean;
}

/** Throws a `bad-endpoint` refusal naming the class, never the address or the host. */
export function assertAddressAllowed(address: string, policy: EndpointPolicy): void {
  const klass = classifyAddress(address);
  if (klass === 'forbidden') throw new DestinationError('bad-endpoint', 'The S3 endpoint resolves to a link-local, metadata or otherwise reserved address and is refused.');
  if (klass === 'private' && !policy.allowPrivateNetwork) {
    throw new DestinationError('bad-endpoint', 'The S3 endpoint resolves to a loopback or private-network address; set allowPrivateNetwork on the destination to use one.');
  }
}

/** Checks a literal-IP host (the resolver is not consulted for one). Names are checked when they resolve. */
export function assertHostAllowed(hostname: string, policy: EndpointPolicy): void {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (isIP(bare) !== 0) assertAddressAllowed(bare, policy);
}

export type ResolveAll = (hostname: string) => Promise<LookupAddress[]>;

const defaultResolveAll: ResolveAll = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });

/**
 * A `lookup` for `http.request`/`net.connect`: resolves every address of the name, refuses the connection when ANY of them is
 * not allowed (a name that mixes a public and a metadata address is hostile), and hands the socket the first allowed one.
 */
export function guardedLookup(policy: EndpointPolicy, resolveAll: ResolveAll = defaultResolveAll) {
  return (hostname: string, options: LookupOptions, callback: (error: Error | null, address: string | LookupAddress[], family?: number) => void): void => {
    resolveAll(hostname).then((addresses) => {
      if (addresses.length === 0) throw new DestinationError('network', 'The S3 endpoint host did not resolve.');
      for (const entry of addresses) assertAddressAllowed(entry.address, policy);
      if (options.all === true) callback(null, addresses);
      else callback(null, (addresses[0] as LookupAddress).address, (addresses[0] as LookupAddress).family);
    }).catch((error: unknown) => {
      callback(error instanceof DestinationError ? error : new DestinationError('network', 'The S3 endpoint host could not be resolved.'), []);
    });
  };
}
