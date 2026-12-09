import type { DkimVerdict } from './mail-auth.js';

/**
 * The DKIM wrapper (32-SS3, Milestone 906 part A, PD-192): `mailauth` 8.2.0, imported ONLY as `mailauth/lib/dkim/verify` and ALWAYS with `strict: true` (RFC 6376, RFC 8301, RFC 8463).
 *
 * This module is the one place that knows `mailauth`. It does no I/O of its own: the key lookup is an injected function, so the worker (`dkim-worker.ts`, which serves DNS answers the Hub already
 * fetched) and the specs (a fake resolver, never the network) use the same code. The library is loaded lazily inside `verifyDkimSignatures`, so the Hub process, which imports the worker
 * registry, never pays for it; only a `mail.dkim` child does.
 *
 * **What the wrapper adds to the library**
 * - A signature with an unsigned tail (`l=` shorter than the body) is NEVER a plain `pass`: `mailauth` reports `pass` with `status.underSized > 0`, and the wrapper turns that into `policy`
 *   (RFC 6376 section 8.2: an attacker can append content after the signed prefix).
 * - A missing, unusable or revoked key is `permerror` (the library calls it `neutral`); a DNS failure is `temperror`; a body or header that does not verify, a malformed signature and an expired one are `fail`.
 * - An unsigned message has no verdicts at all (the library's nameless "message not signed" row is dropped).
 * - Alignment is the library's own (`status.aligned`): relaxed DMARC alignment between the `d=` domain and the author domain of the single From header, through the Public Suffix List
 *   (`tldts`), so `d=co.uk` or `d=com` never aligns with anything, and a message with two From headers has no aligned signature.
 */
export type DkimSignatureResult = 'pass' | 'fail' | 'neutral' | 'policy' | 'temperror' | 'permerror';

export interface DkimSignatureVerdict {
  /** The `d=` domain, lower case, or null when the signature had none. */
  domain: string | null;
  selector: string | null;
  result: DkimSignatureResult;
  /** The signing domain shares the organizational domain of the message's From header. Only a `pass` that is also aligned can authenticate a sender. */
  aligned: boolean;
  /** A short fixed-vocabulary reason (`ok`, `body hash did not verify`, `no key`, `body-length-limit-unsigned-tail`, ...); never message content. */
  reason: string;
}

/**
 * The key lookup the verifier calls with `<selector>._domainkey.<domain>`. It resolves to the TXT records of the name (one string per record, its chunks already joined) and REJECTS with a
 * `code`: `ENOTFOUND` or `ENODATA` for "there is no such record" (a `permerror`), anything else for a failure that may pass (a `temperror`).
 */
export type DkimTxtLookup = (name: string) => Promise<readonly string[]>;

export interface DkimVerifyOptions {
  resolveTxt: DkimTxtLookup;
  /** The clock for `x=` expiry, epoch milliseconds (injected by specs). */
  now?: number;
  /** The smallest RSA key accepted (default 1024: a smaller key is `policy`). */
  minRsaBits?: number;
}

/** How many signatures of one message are verified (the library's default is 20; the Hub prefetches at most this many key names). */
export const DKIM_MAX_SIGNATURES = 10;

const KEY_PROBLEMS: ReadonlySet<string> = new Set(['no key', 'unknown key version', 'unknown key type', 'invalid public key', 'inappropriate hash algorithm', 'key not for email']);

interface LibraryStatus { result?: unknown; comment?: unknown; aligned?: unknown; underSized?: unknown }
interface LibrarySignature { signingDomain?: unknown; selector?: unknown; status?: LibraryStatus }

/** The library calls these `neutral`; RFC 6376 treats a signature that is malformed (including `l=` beyond the body, in strict mode) or past `x=` as one that does not verify. */
const INVALID_SIGNATURE: ReadonlySet<string> = new Set(['expired', 'signature syntax error']);

const RESULTS: ReadonlySet<string> = new Set(['pass', 'fail', 'neutral', 'policy', 'temperror', 'permerror']);

function lookupError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** The verdict of every DKIM-Signature of `raw` (at most `DKIM_MAX_SIGNATURES`), in message order; an unsigned message has none. Never throws for a hostile message: a failure of the library is a `temperror`. */
export async function verifyDkimSignatures(raw: Uint8Array, options: DkimVerifyOptions): Promise<DkimSignatureVerdict[]> {
  const { dkimVerify } = await import('mailauth/lib/dkim/verify');
  let report: Awaited<ReturnType<typeof dkimVerify>>;
  try {
    report = await dkimVerify(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength), {
      strict: true,
      minBitLength: options.minRsaBits ?? 1024,
      curTime: new Date(options.now ?? Date.now()),
      maxSignatures: DKIM_MAX_SIGNATURES,
      resolver: async (name: string, type: string) => {
        if (type !== 'TXT') throw lookupError('ENODATA');
        const records = await options.resolveTxt(name);
        // The library reads the FIRST record only; a name with two key records is ambiguous, so it is not a key.
        const keys = records.filter((record) => /(^|;)\s*p\s*=/.test(record));
        if (keys.length === 0) throw lookupError('ENODATA');
        if (keys.length > 1) throw lookupError('EINVALIDVAL');
        return [[keys[0]!]];
      },
    });
  } catch {
    return [{ domain: null, selector: null, result: 'temperror', aligned: false, reason: 'verifier-failure' }];
  }
  const out: DkimSignatureVerdict[] = [];
  for (const entry of report.results as unknown as LibrarySignature[]) {
    const status = entry.status ?? {};
    // An unsigned message comes back as one nameless `neutral` row ("message not signed"): that is no signature at all.
    if (entry.signingDomain === undefined && status.comment === 'message not signed') continue;
    let result = typeof status.result === 'string' && RESULTS.has(status.result) ? (status.result as DkimSignatureResult) : 'neutral';
    let reason = typeof status.comment === 'string' && status.comment.length > 0 ? status.comment.slice(0, 80) : '';
    if (result === 'pass' && typeof status.underSized === 'number' && status.underSized > 0) {
      result = 'policy';
      reason = 'body-length-limit-unsigned-tail';
    } else if (result === 'neutral' && KEY_PROBLEMS.has(reason)) {
      result = 'permerror';
    } else if (result === 'neutral' && INVALID_SIGNATURE.has(reason)) {
      result = 'fail';
    }
    if (result === 'pass' && reason === '') reason = 'ok';
    out.push({
      domain: typeof entry.signingDomain === 'string' ? entry.signingDomain.toLowerCase() : null,
      selector: typeof entry.selector === 'string' ? entry.selector : null,
      result,
      aligned: typeof status.aligned === 'string' && status.aligned.length > 0,
      reason,
    });
  }
  return out;
}

/**
 * Folds the per-signature verdicts into the one `DkimVerdict` the sender decision (`mail-auth.ts`) takes. `pass` carries the `d=` domains of the signatures that passed AND are aligned with the
 * From header (a forwarder's own valid signature never authenticates the author). Otherwise: `temperror` when a signature could not be checked for a reason that may pass (a DNS failure; it
 * wins because the missing answer may have been the author's key), then `policy` (an `l=` signature, a weak key), then `fail` for everything else (a bad signature, a missing key, a valid
 * signature of another domain), and `none` for an unsigned message.
 */
export function summariseDkim(signatures: readonly DkimSignatureVerdict[]): DkimVerdict {
  if (signatures.length === 0) return { status: 'none' };
  const domains = [...new Set(signatures.filter((s) => s.result === 'pass' && s.aligned && s.domain !== null).map((s) => s.domain as string))];
  if (domains.length > 0) return { status: 'pass', domains };
  if (signatures.some((s) => s.result === 'temperror')) return { status: 'temperror' };
  if (signatures.some((s) => s.result === 'policy')) return { status: 'policy' };
  return { status: 'fail' };
}
