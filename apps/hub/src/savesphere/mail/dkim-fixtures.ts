import { generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { dkimSign } from 'mailauth/lib/dkim/sign';
import type { DkimTxtResolver } from './dkim-verifier.js';

/**
 * SPEC-ONLY helpers for the DKIM specs (32-SS3, Milestone 906): throwaway keys, a fake key resolver (no spec makes a DNS query) and a signer. Messages are signed with `mailauth`'s signer, which
 * is independent of both the production wrapper's code path and the hand-rolled oracle, so a signature that verifies under both is a real cross-check. Never imported by production code.
 */
interface KeyPair { privateKey: KeyObject; publicKey: KeyObject }
export const rsa2048: KeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const rsa1024: KeyPair = generateKeyPairSync('rsa', { modulusLength: 1024 });
export const ed25519: KeyPair = generateKeyPairSync('ed25519');
/** A second RSA key, published under a selector the message was NOT signed with (a rotated key). */
export const rsaRotated: KeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });

const pem = (key: KeyPair): string => key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const rsaRecord = (key: KeyPair): string => `v=DKIM1; k=rsa; p=${key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`;
const edRecord = (key: KeyPair): string => `v=DKIM1; k=ed25519; p=${key.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')}`;

/** The key records of the fake DNS, by selector and domain. */
export function dkimDnsRecords(): Map<string, string> {
  const records = new Map<string, string>();
  for (const domain of ['example.org', 'example.test', 'mail.example.org', 'other.example']) {
    records.set(`rsa._domainkey.${domain}`, rsaRecord(rsa2048));
    records.set(`ed._domainkey.${domain}`, edRecord(ed25519));
    records.set(`weak._domainkey.${domain}`, rsaRecord(rsa1024));
    records.set(`revoked._domainkey.${domain}`, 'v=DKIM1; k=rsa; p=');
    // The message is signed with `rsa2048` under selector `rotated`, but the record now holds another key.
    records.set(`rotated._domainkey.${domain}`, rsaRecord(rsaRotated));
  }
  return records;
}

export type FakeDnsFailure = 'timeout' | 'servfail';
export interface FakeDns {
  resolveTxt: DkimTxtResolver;
  /** Every name asked, in order. */
  asked: string[];
  records: Map<string, string>;
  /** Make a name fail like a resolver does. */
  fail: Map<string, FakeDnsFailure>;
}

/** A fake resolver over a map: an absent name rejects `ENOTFOUND`, a failing name rejects with `ETIMEOUT` or `ESERVFAIL`. */
export function fakeDns(records: Map<string, string> = dkimDnsRecords()): FakeDns {
  const dns: FakeDns = {
    asked: [], records, fail: new Map(),
    resolveTxt: (name) => {
      dns.asked.push(name);
      const failure = dns.fail.get(name.toLowerCase());
      if (failure !== undefined) return Promise.reject(Object.assign(new Error(failure), { code: failure === 'timeout' ? 'ETIMEOUT' : 'ESERVFAIL' }));
      const record = records.get(name.toLowerCase());
      if (record === undefined) return Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' }));
      return Promise.resolve([record]);
    },
  };
  return dns;
}

const BODY = 'Hello,\r\n\r\nThis is the body.\r\nSecond line  with   spaces.\r\n';

/** An unsigned CRLF message; the From header and the body can be replaced. */
export function plainMessage(options: { from?: string; body?: string; subject?: string; messageId?: string } = {}): string {
  return `From: ${options.from ?? 'Alice <alice@example.org>'}\r\nTo: save@dude.example.test\r\nSubject: ${options.subject ?? 'Test message'}\r\nDate: Mon, 07 Dec 2026 10:00:00 +0000\r\n`
    + `Message-ID: ${options.messageId ?? '<m1@example.org>'}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\n${options.body ?? BODY}`;
}

export interface SignOptions {
  selector?: string;
  domain?: string;
  key?: KeyPair;
  canonicalization?: string;
  maxBodyLength?: number;
  signTime?: Date;
  expires?: Date;
}

/** The message with a DKIM-Signature prepended (so a second call adds a second, outer signature). */
export async function signed(message: string, options: SignOptions = {}): Promise<string> {
  const result = await dkimSign(message, {
    canonicalization: options.canonicalization ?? 'relaxed/relaxed',
    ...(options.signTime === undefined ? {} : { signTime: options.signTime }),
    ...(options.expires === undefined ? {} : { expires: options.expires }),
    signatureData: [{
      signingDomain: options.domain ?? 'example.org', selector: options.selector ?? 'rsa', privateKey: pem(options.key ?? rsa2048),
      ...(options.maxBodyLength === undefined ? {} : { maxBodyLength: options.maxBodyLength }),
    }],
  });
  if (!result.signatures) throw new Error(`signing failed: ${JSON.stringify(result.errors)}`);
  return result.signatures + message;
}
