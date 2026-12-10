import { normalizeMailAddress } from '@dude-devtools/contracts/hub';
import type { MailCfAuthVerdict } from '@dude-devtools/contracts/hub';

/**
 * Who sent a message, as far as the Hub will believe it (32-SS3, Milestone 905 part B, PD-192). PURE: no I/O, no clock, no Hub state.
 *
 * **An authenticated sender is one of two things:**
 * 1. the Hub's OWN DKIM verification (`DkimVerifier`, Milestone 906) found a passing signature whose `d=` domain is ALIGNED with the From domain; or
 * 2. the Email Worker reported `dmarc=pass` in `x-dude-cf-auth` (its normalised reading of Cloudflare's first `Authentication-Results` field).
 *
 * Header trust: the Worker's verdict is an INPUT to this module, supplied by the one route that carries it (`POST /api/v1/ingest/mail`, authenticated by an `ingest:mail` token). Nothing here
 * ever reads `Authentication-Results` out of a message, and no other channel passes a verdict. A stolen `ingest:mail` token can claim `dmarc=pass`, which is why its scope is this route only and
 * why the owner's sender ALLOWLIST (below) still applies on top of authentication.
 *
 * **The allowlist** is the owner's list of exact addresses and `@domain` entries (a domain entry means exactly that domain, never its subdomains). An EMPTY allowlist accepts nothing (fail closed).
 * Authentication is checked first; a sender that is authenticated but not listed is `sender-not-allowed`.
 */

/**
 * The outcome of the Hub's own DKIM verification (`mailauth` behind a wrapper, Milestone 906). `pass` carries the `d=` domains of the signatures that verified WITHOUT a policy flag: a signature with an
 * unsigned tail (`l=`) is `policy`, never a pass (RFC 6376 section 8.2). `not-verified` means the verifier did not run (no verifier is wired, or the Worker's `dmarc=pass` made it unnecessary): only the Worker's verdict can authenticate then. `temperror` is a DNS or process failure that may pass: with nothing else authenticating the sender the ingest service answers 5xx so the Worker retries.
 */
export type DkimVerdict =
  | { status: 'pass'; domains: readonly string[] }
  | { status: 'fail' | 'none' | 'policy' | 'temperror' | 'not-verified' };

/** Verifies the DKIM signatures of one raw message. It must not throw; a failure of its own is `temperror`. */
export interface DkimVerifier {
  verify(raw: Uint8Array): Promise<DkimVerdict>;
}

/** The default of a Hub built without a verifier (specs): nothing is verified, so only the Worker's `dmarc=pass` authenticates a sender. `run` wires `createDkimVerifier` (Milestone 906). */
export const notVerifiedDkim: DkimVerifier = { verify: () => Promise.resolve({ status: 'not-verified' }) };

/** The domain of a normalised address, or null. */
export function domainOfAddress(address: string): string | null {
  const at = address.lastIndexOf('@');
  return at > 0 && at < address.length - 1 ? address.slice(at + 1) : null;
}

/**
 * DMARC's relaxed alignment without the public-suffix list: the signing domain equals the From domain or is a parent of it (`mail.example.com` signed by `example.com`). The signing domain must
 * have at least two labels, so `d=com` never aligns with everything. Both names are compared lower case.
 */
export function isAligned(fromDomain: string, signingDomain: string): boolean {
  const from = fromDomain.toLowerCase();
  const signer = signingDomain.toLowerCase().replace(/\.$/, '');
  if (!signer.includes('.') || signer.startsWith('.')) return false;
  return from === signer || from.endsWith(`.${signer}`);
}

export type SenderAuthentication = { authenticated: true; by: 'dkim' | 'worker-dmarc' } | { authenticated: false };

/** `dkim` is preferred over the Worker's verdict when both would authenticate, because the Hub's own check does not rest on a token-held claim. */
export function authenticateSender(input: { fromDomain: string; dkim: DkimVerdict; cfAuth: MailCfAuthVerdict }): SenderAuthentication {
  if (input.dkim.status === 'pass' && input.dkim.domains.some((domain) => isAligned(input.fromDomain, domain))) return { authenticated: true, by: 'dkim' };
  if (input.cfAuth === 'dmarc=pass') return { authenticated: true, by: 'worker-dmarc' };
  return { authenticated: false };
}

/** Whether the allowlist admits `address` (an exact entry, or the `@domain` entry of its domain). `entries` are normalised (`normalizeMailAllowlistEntry`); an empty list admits nothing. */
export function isSenderAllowed(entries: ReadonlySet<string> | readonly string[], address: string): boolean {
  const set = entries instanceof Set ? entries : new Set(entries);
  if (set.size === 0) return false;
  const domain = domainOfAddress(address);
  return set.has(address) || (domain !== null && set.has(`@${domain}`));
}

export type MailSenderDecision =
  | { accepted: true; by: 'dkim' | 'worker-dmarc'; from: string }
  | { accepted: false; reason: 'no-sender' | 'unauthenticated' | 'sender-not-allowed' };

export interface MailSenderInput {
  /** The From address the PARSER read (never the envelope sender, never a header the Worker made up). */
  from: string | null;
  dkim: DkimVerdict;
  cfAuth: MailCfAuthVerdict;
  allowlist: ReadonlySet<string> | readonly string[];
}

/** The whole sender decision: a From address, then authentication, then the allowlist. */
export function decideSender(input: MailSenderInput): MailSenderDecision {
  const from = input.from === null ? null : normalizeMailAddress(input.from);
  const domain = from === null ? null : domainOfAddress(from);
  if (from === null || domain === null) return { accepted: false, reason: 'no-sender' };
  const authentication = authenticateSender({ fromDomain: domain, dkim: input.dkim, cfAuth: input.cfAuth });
  if (!authentication.authenticated) return { accepted: false, reason: 'unauthenticated' };
  if (!isSenderAllowed(input.allowlist, from)) return { accepted: false, reason: 'sender-not-allowed' };
  return { accepted: true, by: authentication.by, from };
}
