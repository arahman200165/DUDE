import { classifyAddress } from './address.js';
import { DEFAULT_PORTS, createFetcher } from './fetcher-core.js';
import type { SafeFetch } from './fetcher-core.js';

/**
 * Spec-only fetcher factory (the production module has no relaxation switch, PD-190). It is imported by specs and spec fixtures only, never by Hub code.
 * `ports` adds allowed ports (a local fake server's), `allowPrivate` treats loopback and private ranges as allowed (forbidden ones, such as the metadata address, stay refused) and
 * `connectOverride` connects somewhere else after the address check passed (the checked address is still what the fetcher reports).
 */
export interface TestFetcherOptions {
  ports?: readonly number[];
  allowPrivate?: boolean;
  connectOverride?: (checked: string, port: number) => { address: string; port: number };
}

export function createTestSafeFetch(options: TestFetcherOptions = {}): SafeFetch {
  return createFetcher({
    allowedPorts: [...DEFAULT_PORTS, ...(options.ports ?? [])],
    isAddressAllowed: (address) => {
      const klass = classifyAddress(address);
      return klass === 'public' || (options.allowPrivate === true && klass === 'private');
    },
    denyLocalNames: options.allowPrivate !== true,
    ...(options.connectOverride === undefined ? {} : { connectOverride: options.connectOverride }),
  });
}
