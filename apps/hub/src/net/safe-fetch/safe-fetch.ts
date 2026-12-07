import { classifyAddress } from './address.js';
import { DEFAULT_PORTS, createFetcher } from './fetcher-core.js';

/**
 * The production SSRF-safe fetcher (32-SS3, Milestone 896, PD-190): ports 80 and 443, public addresses only, local host names refused, the socket pinned to the checked address.
 * Read `fetcher-core.ts` for every rule. There is no option to relax any of it; the specs use `safe-fetch.testing.ts`.
 */
export const safeFetch = createFetcher({
  allowedPorts: DEFAULT_PORTS,
  isAddressAllowed: (address) => classifyAddress(address) === 'public',
  denyLocalNames: true,
});
