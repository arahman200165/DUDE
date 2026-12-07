import { lookup as dnsLookup } from 'node:dns';
import type { LookupAddress } from 'node:dns';

/** The default resolver (the guard's own `defaultResolveAll` is not exported): every address, verbatim order. */
export const guardedLookupResolveAll = (hostname: string): Promise<LookupAddress[]> =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => (error ? reject(error) : resolve(addresses)));
  });
