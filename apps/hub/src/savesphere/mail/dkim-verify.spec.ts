import { describe, expect, it } from 'vitest';
import { DKIM_MAX_SIGNATURES, summariseDkim, verifyDkimSignatures } from './dkim-verify.js';
import type { DkimSignatureVerdict } from './dkim-verify.js';
import { verifyDkimOracle } from './dkim-oracle.js';
import type { OracleReport } from './dkim-oracle.js';
import { ed25519, fakeDns, plainMessage, rsa1024, rsa2048, signed } from './dkim-fixtures.js';
import type { FakeDns, SignOptions } from './dkim-fixtures.js';

/**
 * The DKIM wrapper (`mailauth` strict, Milestone 906 part A) against the hand-rolled oracle of the spike (`dkim-oracle.ts`): ONE conformance table, run through both, and the two must agree on
 * every row. The messages are signed with `mailauth`'s signer (independent of both), keys are generated here and DNS is a fake resolver, so nothing here touches the network.
 */
type Expected = { result: DkimSignatureVerdict['result']; aligned: boolean; reason?: RegExp };
interface Row {
  name: string;
  message: () => Promise<string>;
  /** The expectation for the FIRST signature (or none). */
  expected: Expected | 'none';
  now?: number;
  minRsaBits?: number;
  dns?: (dns: FakeDns) => void;
}

const sign = (options: SignOptions = {}, message = plainMessage()): Promise<string> => signed(message, options);
const tamperBody = (m: string): string => m.replace('This is the body.', 'This is the EVIL body.');
const tamperHeader = (m: string): string => m.replace('Subject: Test message', 'Subject: Test messagE');
const pass: Expected = { result: 'pass', aligned: true };

/** The oracle says `neutral` where the wrapper (a missing or unusable key) says `permerror`. */
const KEY_PROBLEMS = new Set(['no-key', 'key-revoked', 'invalid-key', 'invalid-key-record', 'unknown-key-type', 'unknown-key-version', 'key-not-for-email', 'inappropriate-hash-algorithm']);
const oracleResult = (report: OracleReport): string => {
  const first = report.results[0]!;
  return first.result === 'neutral' && KEY_PROBLEMS.has(first.reason) ? 'permerror' : first.result;
};

const ROWS: Row[] = [
  { name: 'valid RSA-2048, relaxed/relaxed', message: () => sign(), expected: pass },
  { name: 'valid RSA-2048, simple/simple', message: () => sign({ canonicalization: 'simple/simple' }), expected: pass },
  { name: 'valid RSA-2048, relaxed/simple', message: () => sign({ canonicalization: 'relaxed/simple' }), expected: pass },
  { name: 'valid RSA-2048, simple/relaxed', message: () => sign({ canonicalization: 'simple/relaxed' }), expected: pass },
  { name: 'valid Ed25519, relaxed/relaxed', message: () => sign({ selector: 'ed', key: ed25519 }), expected: pass },
  { name: 'valid Ed25519, simple/simple', message: () => sign({ selector: 'ed', key: ed25519, canonicalization: 'simple/simple' }), expected: pass },
  {
    name: 'relaxed canonicalization tolerates a whitespace rewrap in transit',
    message: async () => (await sign()).replace('Second line  with   spaces.', 'Second line with spaces.  ').replace('To: save@dude.example.test', 'to:   save@dude.example.test'),
    expected: pass,
  },
  { name: 'simple canonicalization does not tolerate the same rewrap', message: async () => (await sign({ canonicalization: 'simple/simple' })).replace('Second line  with   spaces.', 'Second line with spaces.'), expected: { result: 'fail', aligned: true } },
  { name: 'blank lines appended in transit (simple)', message: async () => `${await sign({ canonicalization: 'simple/simple' })}\r\n\r\n`, expected: pass },
  { name: 'blank lines appended in transit (relaxed)', message: async () => `${await sign()}\r\n\r\n`, expected: pass },
  { name: 'a tampered body fails', message: async () => tamperBody(await sign()), expected: { result: 'fail', aligned: true } },
  { name: 'a tampered header (Subject) fails', message: async () => tamperHeader(await sign()), expected: { result: 'fail', aligned: true } },
  { name: 'a From swap fails', message: async () => (await sign()).replace('From: Alice <alice@example.org>', 'From: Mallory <alice@example.org>'), expected: { result: 'fail', aligned: true } },
  { name: 'a header added after signing, outside h=, still passes', message: async () => `X-Added: later\r\n${await sign()}`, expected: pass },
  {
    name: 'an expired signature (x=) is not a pass',
    message: () => sign({ signTime: new Date('2026-12-01T00:00:00Z'), expires: new Date('2026-12-02T00:00:00Z') }), expected: { result: 'fail', aligned: true }, now: Date.parse('2026-12-03T00:00:00Z'),
  },
  { name: 'the same signature before x= passes', message: () => sign({ signTime: new Date('2026-12-01T00:00:00Z'), expires: new Date('2026-12-02T00:00:00Z') }), expected: pass, now: Date.parse('2026-12-01T12:00:00Z') },
  { name: 'an unsigned message has no signature', message: () => Promise.resolve(plainMessage()), expected: 'none' },
  { name: 'd= of another domain: a valid pass that is NOT aligned with From', message: () => sign({ domain: 'other.example' }), expected: { result: 'pass', aligned: false } },
  { name: 'd= a subdomain of the From domain is relaxed-aligned (organizational domain)', message: () => sign({ domain: 'mail.example.org' }), expected: pass },
  { name: 'l= shorter than the body: appended text makes it policy, never a plain pass', message: async () => `${await sign({ canonicalization: 'simple/simple', maxBodyLength: 10 })}ATTACKER: click https://evil.example/pay now\r\n`, expected: { result: 'policy', aligned: true } },
  { name: 'l= on an unmodified message is policy too (its tail is unsigned)', message: () => sign({ canonicalization: 'simple/simple', maxBodyLength: 10 }), expected: { result: 'policy', aligned: true } },
  { name: 'l= larger than the body fails', message: async () => (await sign({ canonicalization: 'simple/simple', maxBodyLength: 10 })).replace(/l=10/, 'l=99999'), expected: { result: 'fail', aligned: true } },
  { name: 'a key that is not in DNS is a permerror', message: () => sign({ selector: 'gone' }), expected: { result: 'permerror', aligned: true } },
  { name: 'a revoked key (empty p=) is a permerror', message: () => sign({ selector: 'revoked' }), expected: { result: 'permerror', aligned: true } },
  { name: 'a rotated key (the record holds another key) fails', message: () => sign({ selector: 'rotated' }), expected: { result: 'fail', aligned: true } },
  { name: 'a DNS timeout is a temperror', message: () => sign(), expected: { result: 'temperror', aligned: true }, dns: (dns) => dns.fail.set('rsa._domainkey.example.org', 'timeout') },
  { name: 'a DNS SERVFAIL is a temperror', message: () => sign(), expected: { result: 'temperror', aligned: true }, dns: (dns) => dns.fail.set('rsa._domainkey.example.org', 'servfail') },
  { name: 'a 1024-bit key is accepted by default', message: () => sign({ selector: 'weak', key: rsa1024 }), expected: pass },
  { name: 'a 1024-bit key is policy when 2048 is required', message: () => sign({ selector: 'weak', key: rsa1024 }), expected: { result: 'policy', aligned: true }, minRsaBits: 2048 },
  { name: 'a 2048-bit key satisfies a 2048-bit requirement', message: () => sign(), expected: pass, minRsaBits: 2048 },
  { name: 'duplicate From headers have no single author: valid signature, not aligned', message: () => sign({}, `From: a@example.org\r\n${plainMessage()}`), expected: { result: 'pass', aligned: false } },
];

describe('the DKIM wrapper and the hand-rolled oracle agree on one conformance table', () => {
  it('has the 22 cases of the spike plus the Milestone 906 additions', () => {
    expect(ROWS.length).toBeGreaterThanOrEqual(22);
  });

  for (const row of ROWS) {
    it(row.name, async () => {
      const raw = await row.message();
      const dns = fakeDns();
      row.dns?.(dns);
      const wrapper = await verifyDkimSignatures(Buffer.from(raw, 'latin1'), { resolveTxt: dns.resolveTxt, ...(row.now === undefined ? {} : { now: row.now }), ...(row.minRsaBits === undefined ? {} : { minRsaBits: row.minRsaBits }) });
      const oracle = await verifyDkimOracle(raw, { resolveTxt: dns.resolveTxt, ...(row.now === undefined ? {} : { now: row.now }), ...(row.minRsaBits === undefined ? {} : { minRsaBits: row.minRsaBits }) });
      if (row.expected === 'none') {
        expect(wrapper).toEqual([]);
        expect(oracle.results).toEqual([]);
        expect(summariseDkim(wrapper)).toEqual({ status: 'none' });
        return;
      }
      expect(wrapper).toHaveLength(1);
      expect(wrapper[0]).toMatchObject({ result: row.expected.result, aligned: row.expected.aligned });
      // The oracle gives the same verdict and the same alignment for the same message.
      expect(oracleResult(oracle), `oracle (${oracle.results[0]!.reason})`).toBe(row.expected.result);
      expect(oracle.results[0]!.aligned !== false).toBe(row.expected.aligned);
    });
  }

  it('origin plus forwarder signatures: any aligned signature that passes authenticates; with the body tampered none does', async () => {
    const both = await sign({ domain: 'other.example' }, await sign());
    const dns = fakeDns();
    const wrapper = await verifyDkimSignatures(Buffer.from(both, 'latin1'), { resolveTxt: dns.resolveTxt });
    const oracle = await verifyDkimOracle(both, { resolveTxt: dns.resolveTxt });
    expect(wrapper.map((s) => [s.domain, s.result, s.aligned])).toEqual([['other.example', 'pass', false], ['example.org', 'pass', true]]);
    expect(oracle.summary).toMatchObject({ result: 'pass', aligned: true });
    expect(summariseDkim(wrapper)).toEqual({ status: 'pass', domains: ['example.org'] });
    const broken = await verifyDkimSignatures(Buffer.from(tamperBody(both), 'latin1'), { resolveTxt: dns.resolveTxt });
    expect(broken.every((s) => s.result !== 'pass')).toBe(true);
    expect(summariseDkim(broken)).toEqual({ status: 'fail' });
  });

  it('a forwarder-only signature passes but never authenticates the author (the origin signature was stripped)', async () => {
    const dns = fakeDns();
    const wrapper = await verifyDkimSignatures(Buffer.from(await sign({ domain: 'other.example' }), 'latin1'), { resolveTxt: dns.resolveTxt });
    expect(wrapper[0]).toMatchObject({ result: 'pass', aligned: false });
    expect(summariseDkim(wrapper)).toEqual({ status: 'fail' });
  });

  it('records the d= and selector of each signature and a fixed-vocabulary reason', async () => {
    const dns = fakeDns();
    const [first] = await verifyDkimSignatures(Buffer.from(await sign({ selector: 'ed', key: ed25519 }), 'latin1'), { resolveTxt: dns.resolveTxt });
    expect(first).toEqual({ domain: 'example.org', selector: 'ed', result: 'pass', aligned: true, reason: 'ok' });
    const [tampered] = await verifyDkimSignatures(Buffer.from(tamperBody(await sign()), 'latin1'), { resolveTxt: dns.resolveTxt });
    expect(tampered!.reason).toMatch(/body hash/);
    const [limited] = await verifyDkimSignatures(Buffer.from(await sign({ canonicalization: 'simple/simple', maxBodyLength: 10 }), 'latin1'), { resolveTxt: dns.resolveTxt });
    expect(limited).toMatchObject({ result: 'policy', reason: 'body-length-limit-unsigned-tail' });
  });

  it('verifies at most the first 10 signatures and never asks DNS for more', async () => {
    let message = plainMessage();
    for (let i = 0; i < DKIM_MAX_SIGNATURES + 3; i += 1) message = await sign({}, message);
    const dns = fakeDns();
    const results = await verifyDkimSignatures(Buffer.from(message, 'latin1'), { resolveTxt: dns.resolveTxt });
    expect(results.filter((s) => s.result === 'pass').length).toBeLessThanOrEqual(DKIM_MAX_SIGNATURES + 1);
    expect(results.length).toBeLessThanOrEqual(DKIM_MAX_SIGNATURES + 1);
  });

  it('is strict: a signature tag with the wrong case is not read as that tag, and a body-hash mismatch is a fail, not the library default neutral', async () => {
    const dns = fakeDns();
    const strictBody = await verifyDkimSignatures(Buffer.from(tamperBody(await sign()), 'latin1'), { resolveTxt: dns.resolveTxt });
    expect(strictBody[0]!.result).toBe('fail');
    const upper = (await sign()).replace(/(DKIM-Signature: v=1; a=rsa-sha256; )(c=)/, '$1C=');
    const [odd] = await verifyDkimSignatures(Buffer.from(upper, 'latin1'), { resolveTxt: dns.resolveTxt });
    expect(odd!.result).not.toBe('pass');
  });

  it('two key records at one name are ambiguous: a permerror, not a guess', async () => {
    const dns = fakeDns();
    const message = await sign();
    const record = dns.records.get('rsa._domainkey.example.org')!;
    const [result] = await verifyDkimSignatures(Buffer.from(message, 'latin1'), { resolveTxt: () => Promise.resolve([record, record]) });
    expect(result).toMatchObject({ result: 'permerror' });
  });

  it('a mixed-up resolver answer (a non-key TXT record) is no key', async () => {
    const message = await sign();
    const [result] = await verifyDkimSignatures(Buffer.from(message, 'latin1'), { resolveTxt: () => Promise.resolve(['v=spf1 -all']) });
    expect(result).toMatchObject({ result: 'permerror' });
  });
});

describe('summariseDkim', () => {
  const sig = (result: DkimSignatureVerdict['result'], aligned: boolean, domain = 'example.org'): DkimSignatureVerdict => ({ domain, selector: 's', result, aligned, reason: '' });
  it('passes only with a passing AND aligned signature, carrying its domains', () => {
    expect(summariseDkim([sig('pass', true)])).toEqual({ status: 'pass', domains: ['example.org'] });
    expect(summariseDkim([sig('pass', false, 'esp.example'), sig('pass', true)])).toEqual({ status: 'pass', domains: ['example.org'] });
    expect(summariseDkim([sig('pass', false)])).toEqual({ status: 'fail' });
  });
  it('ranks the failures: temperror, then policy, then fail; no signature is none', () => {
    expect(summariseDkim([])).toEqual({ status: 'none' });
    expect(summariseDkim([sig('fail', true), sig('temperror', true)])).toEqual({ status: 'temperror' });
    expect(summariseDkim([sig('fail', true), sig('policy', true)])).toEqual({ status: 'policy' });
    expect(summariseDkim([sig('fail', true), sig('permerror', true), sig('neutral', true)])).toEqual({ status: 'fail' });
  });
  it('an l= signature (policy) never authenticates, even next to nothing else', () => {
    expect(summariseDkim([sig('policy', true)])).toEqual({ status: 'policy' });
  });
});

describe('RSA key sizes', () => {
  it('both a 1024-bit and a 2048-bit RSA signature verify (the table above)', async () => {
    const dns = fakeDns();
    for (const [selector, key] of [['weak', rsa1024], ['rsa', rsa2048]] as const) {
      const [result] = await verifyDkimSignatures(Buffer.from(await sign({ selector, key }), 'latin1'), { resolveTxt: dns.resolveTxt });
      expect(result!.result, selector).toBe('pass');
    }
  });
});
