import { describe, expect, it } from 'vitest';
import { MAIL_CF_AUTH_VERDICTS } from '@dude-devtools/contracts/hub';
import type { MailCfAuthVerdict } from '@dude-devtools/contracts/hub';
import { authenticateSender, decideSender, domainOfAddress, isAligned, isSenderAllowed, notVerifiedDkim } from './mail-auth.js';
import type { DkimVerdict } from './mail-auth.js';

const PASS = (...domains: string[]): DkimVerdict => ({ status: 'pass', domains });
const NOT_VERIFIED: DkimVerdict = { status: 'not-verified' };

describe('DKIM alignment', () => {
  it('aligns when the signer equals the From domain or is its parent, in any case', () => {
    expect(isAligned('example.com', 'example.com')).toBe(true);
    expect(isAligned('Mail.Example.com', 'EXAMPLE.com')).toBe(true);
    expect(isAligned('a.b.example.com', 'example.com')).toBe(true);
    expect(isAligned('example.com', 'example.com.')).toBe(true);
  });
  it('does not align a different domain, a child signer, a lookalike suffix or a bare TLD', () => {
    expect(isAligned('example.com', 'mail.example.com')).toBe(false);
    expect(isAligned('example.com', 'other.com')).toBe(false);
    expect(isAligned('notexample.com', 'example.com')).toBe(false);
    expect(isAligned('example.com.evil.test', 'example.com')).toBe(false);
    expect(isAligned('example.com', 'com')).toBe(false);
    expect(isAligned('example.com', '')).toBe(false);
    expect(isAligned('example.com', '.com')).toBe(false);
  });
});

describe('authenticateSender', () => {
  it('authenticates by an aligned DKIM pass, whatever the Worker said', () => {
    for (const cfAuth of MAIL_CF_AUTH_VERDICTS) {
      expect(authenticateSender({ fromDomain: 'example.com', dkim: PASS('example.com'), cfAuth })).toEqual({ authenticated: true, by: 'dkim' });
    }
  });
  it('authenticates by the Worker verdict dmarc=pass when DKIM was not verified', () => {
    expect(authenticateSender({ fromDomain: 'example.com', dkim: NOT_VERIFIED, cfAuth: 'dmarc=pass' })).toEqual({ authenticated: true, by: 'worker-dmarc' });
  });
  it('only dmarc=pass counts: fail, none and unavailable do not', () => {
    for (const cfAuth of ['dmarc=fail', 'dmarc=none', 'unavailable'] as const satisfies readonly MailCfAuthVerdict[]) {
      expect(authenticateSender({ fromDomain: 'example.com', dkim: NOT_VERIFIED, cfAuth })).toEqual({ authenticated: false });
    }
  });
  it('an unaligned DKIM pass is not enough, and neither are a policy, fail, none or temperror result', () => {
    expect(authenticateSender({ fromDomain: 'example.com', dkim: PASS('attacker.test'), cfAuth: 'unavailable' })).toEqual({ authenticated: false });
    expect(authenticateSender({ fromDomain: 'example.com', dkim: PASS('mail.example.com'), cfAuth: 'dmarc=none' })).toEqual({ authenticated: false });
    for (const status of ['policy', 'fail', 'none', 'temperror', 'not-verified'] as const) {
      expect(authenticateSender({ fromDomain: 'example.com', dkim: { status }, cfAuth: 'dmarc=fail' }), status).toEqual({ authenticated: false });
    }
  });
  it('an aligned pass among several signatures is enough', () => {
    expect(authenticateSender({ fromDomain: 'example.com', dkim: PASS('esp.test', 'example.com'), cfAuth: 'unavailable' })).toEqual({ authenticated: true, by: 'dkim' });
  });
  it('the default verifier verifies nothing, so only the Worker verdict can authenticate until Milestone 906', async () => {
    expect(await notVerifiedDkim.verify(new Uint8Array([1, 2, 3]))).toEqual({ status: 'not-verified' });
  });
});

describe('the sender allowlist', () => {
  it('matches an exact address or the @domain entry of that exact domain, never a subdomain', () => {
    const list = ['alice@example.com', '@corp.test'];
    expect(isSenderAllowed(list, 'alice@example.com')).toBe(true);
    expect(isSenderAllowed(list, 'bob@example.com')).toBe(false);
    expect(isSenderAllowed(list, 'anyone@corp.test')).toBe(true);
    expect(isSenderAllowed(list, 'anyone@mail.corp.test')).toBe(false);
    expect(isSenderAllowed(list, 'anyone@evilcorp.test')).toBe(false);
    expect(isSenderAllowed(new Set(list), 'anyone@corp.test')).toBe(true);
  });
  it('an empty allowlist admits nothing (fail closed)', () => {
    expect(isSenderAllowed([], 'alice@example.com')).toBe(false);
    expect(isSenderAllowed(new Set<string>(), 'alice@example.com')).toBe(false);
  });
  it('splits a domain at the last @', () => {
    expect(domainOfAddress('a@example.com')).toBe('example.com');
    expect(domainOfAddress('@example.com')).toBeNull();
    expect(domainOfAddress('a@')).toBeNull();
    expect(domainOfAddress('nodomain')).toBeNull();
  });
});

describe('decideSender', () => {
  const allowlist = ['alice@example.com'];
  const base = { from: 'Alice@Example.com', dkim: NOT_VERIFIED, cfAuth: 'dmarc=pass' as MailCfAuthVerdict, allowlist };
  it('accepts an authenticated, allowed sender and normalises the address', () => {
    expect(decideSender(base)).toEqual({ accepted: true, by: 'worker-dmarc', from: 'alice@example.com' });
    expect(decideSender({ ...base, dkim: PASS('example.com'), cfAuth: 'unavailable' })).toEqual({ accepted: true, by: 'dkim', from: 'alice@example.com' });
  });
  it('drops an unauthenticated sender even when it is on the list', () => {
    expect(decideSender({ ...base, cfAuth: 'dmarc=fail' })).toEqual({ accepted: false, reason: 'unauthenticated' });
    expect(decideSender({ ...base, cfAuth: 'unavailable' })).toEqual({ accepted: false, reason: 'unauthenticated' });
  });
  it('drops an authenticated sender that is not on the list, and every sender when the list is empty', () => {
    expect(decideSender({ ...base, from: 'mallory@example.com' })).toEqual({ accepted: false, reason: 'sender-not-allowed' });
    expect(decideSender({ ...base, allowlist: [] })).toEqual({ accepted: false, reason: 'sender-not-allowed' });
  });
  it('drops a message with no usable From address', () => {
    for (const from of [null, '', 'not an address', 'Alice <alice@example.com>']) expect(decideSender({ ...base, from }), String(from)).toEqual({ accepted: false, reason: 'no-sender' });
  });
  it('authentication is judged against the From domain: a DKIM pass for another domain does not authenticate', () => {
    expect(decideSender({ ...base, dkim: PASS('attacker.test'), cfAuth: 'dmarc=none' })).toEqual({ accepted: false, reason: 'unauthenticated' });
  });
});
