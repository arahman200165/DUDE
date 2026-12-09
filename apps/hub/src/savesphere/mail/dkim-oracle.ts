import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/**
 * SPEC-ONLY. Never imported by production code (the Hub verifies DKIM with `mailauth` behind `dkim-verify.ts`).
 *
 * The hand-rolled DKIM verifier of the 32-SS3 mail spike (`docs/delivery/spikes/ss3/mail/src/dkim-verify.mjs`), ported to TypeScript unchanged in behaviour: RFC 6376 plus RFC 8463 (Ed25519) and
 * RFC 8301 (no rsa-sha1), over `node:crypto`, no dependency. It is kept as a TEST ORACLE and a documented fallback: `dkim-verify.spec.ts` runs the same conformance table through the production
 * wrapper and through this, and requires them to agree, so a mistake in either one (canonicalization, header selection, `l=`, alignment, expiry) shows up as a disagreement.
 *
 * `resolveTxt(name)` resolves to one string per TXT record (chunks already joined) and rejects with `code` `ENOTFOUND` or `ENODATA` for an absent record.
 */
const CRLF = '\r\n';
const SUPPORTED = new Set(['rsa-sha256', 'ed25519-sha256']);
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface OracleHeader { raw: string; name: string; lname: string; value: string }
export interface OracleSignatureResult {
  result: 'pass' | 'fail' | 'neutral' | 'policy' | 'temperror';
  reason: string;
  d: string | null; s: string | null; a: string | null; i: string | null;
  aligned: false | 'strict' | 'relaxed';
  flags: string[]; warnings: string[];
  unsignedBytes?: number;
}
export interface OracleReport {
  headerFromDomain: string | null;
  results: OracleSignatureResult[];
  summary: { result: OracleSignatureResult['result'] | 'none'; aligned: boolean; d?: string | null; reason?: string };
}
export interface OracleOptions { resolveTxt: (name: string) => Promise<readonly string[]>; now?: number; minRsaBits?: number; maxSignatures?: number }

interface Ctx { resolveTxt: OracleOptions['resolveTxt']; now: number; minRsaBits: number; fromDomain: string | null }

export function splitMessage(raw: Uint8Array | string): { headerText: string; body: string } {
  const s = typeof raw === 'string' ? raw : Buffer.from(raw).toString('latin1');
  const i = s.indexOf(CRLF + CRLF);
  if (i < 0) return { headerText: s.endsWith(CRLF) ? s : s + CRLF, body: '' };
  return { headerText: s.slice(0, i + 2), body: s.slice(i + 4) };
}

export function parseHeaders(headerText: string): OracleHeader[] {
  const fields: string[] = [];
  for (const line of headerText.split(CRLF)) {
    if (line === '') continue;
    if (/^[ \t]/.test(line) && fields.length > 0) fields[fields.length - 1] += CRLF + line;
    else fields.push(line);
  }
  return fields.map((raw) => {
    const c = raw.indexOf(':');
    const name = c < 0 ? raw : raw.slice(0, c);
    return { raw, name, lname: name.trim().toLowerCase(), value: c < 0 ? '' : raw.slice(c + 1) };
  });
}

export function canonBody(body: string, mode: string): string {
  let b = body;
  if (mode === 'relaxed') {
    b = b.split(CRLF).map((l) => l.replace(/[ \t]+/g, ' ').replace(/ $/, '')).join(CRLF);
    b = b.replace(/(\r\n)+$/, '');
    return b === '' ? '' : b + CRLF;
  }
  b = b.replace(/(\r\n)+$/, '');
  return b + CRLF;
}

export function canonHeader(h: OracleHeader, mode: string): string {
  if (mode === 'simple') return h.raw;
  const name = h.name.trim().toLowerCase();
  const value = h.value.replace(/\r\n(?=[ \t])/g, '').replace(/[ \t]+/g, ' ').replace(/^ /, '').replace(/ $/, '');
  return `${name}:${value}`;
}

export function parseTagList(v: string): Record<string, string> | null {
  const tags: Record<string, string> = {};
  for (const part of v.split(';')) {
    const t = part.trim();
    if (!t) continue;
    const eq = t.indexOf('=');
    if (eq < 1) return null;
    const k = t.slice(0, eq).trim();
    if (k in tags) return null;
    tags[k] = t.slice(eq + 1).replace(/[ \t\r\n]+/g, k === 'b' || k === 'bh' || k === 'h' ? '' : ' ').trim();
  }
  return tags;
}

export function fromDomain(headers: OracleHeader[]): string | null {
  const froms = headers.filter((h) => h.lname === 'from');
  if (froms.length !== 1) return null;
  const stripped = froms[0]!.value.replace(/"(?:[^"\\]|\\.)*"/g, '').replace(/\([^)]*\)/g, '');
  const addrs = [...stripped.matchAll(/<([^<>]+)>|([^\s,<>;:]+@[^\s,<>;:]+)/g)].map((m) => (m[1] ?? m[2]) as string);
  const domains = [...new Set(addrs.map((a) => a.slice(a.lastIndexOf('@') + 1).toLowerCase()))];
  return domains.length === 1 ? domains[0]! : null;
}

/** Relaxed alignment: one domain is the other or a subdomain of the other (the oracle has no Public Suffix List; the specs only use names where that makes no difference). */
export function alignment(from: string | null, d: string | null): false | 'strict' | 'relaxed' {
  if (!from || !d) return false;
  const f = from.toLowerCase();
  const x = d.toLowerCase();
  if (f === x) return 'strict';
  if (f.endsWith('.' + x) || x.endsWith('.' + f)) return 'relaxed';
  return false;
}

type KeyInfo = { error: string; bits?: number } | { key: KeyObject; type: string; testing: boolean; hashes: string[] | null; bits: number | undefined; error?: undefined };

function keyFromRecord(rec: string, { minRsaBits }: { minRsaBits: number }): KeyInfo {
  const tags = parseTagList(rec.replace(/\s+/g, ' '));
  if (!tags) return { error: 'invalid-key-record' };
  if (tags['v'] && tags['v'] !== 'DKIM1') return { error: 'unknown-key-version' };
  const k = (tags['k'] ?? 'rsa').toLowerCase();
  if (tags['p'] === undefined) return { error: 'invalid-key-record' };
  if (tags['p'] === '') return { error: 'key-revoked' };
  if (tags['s'] && !tags['s'].split(':').map((x) => x.trim()).some((x) => x === '*' || x === 'email')) return { error: 'key-not-for-email' };
  const der = Buffer.from(tags['p'], 'base64');
  try {
    let key: KeyObject;
    if (k === 'ed25519') {
      if (der.length !== 32) return { error: 'invalid-key' };
      key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, der]), format: 'der', type: 'spki' });
    } else if (k === 'rsa') {
      key = createPublicKey({ key: der, format: 'der', type: 'spki' });
      const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
      if (bits < minRsaBits) return { error: 'weak-key', bits };
    } else return { error: 'unknown-key-type' };
    return { key, type: k, testing: (tags['t'] ?? '').split(':').includes('y'), hashes: tags['h'] ? tags['h'].split(':').map((x) => x.trim()) : null, bits: key.asymmetricKeyDetails?.modulusLength };
  } catch { return { error: 'invalid-key' }; }
}

async function verifyOne(sigHeader: OracleHeader, headers: OracleHeader[], body: string, ctx: Ctx): Promise<OracleSignatureResult> {
  const out: OracleSignatureResult = { result: 'neutral', reason: '', d: null, s: null, a: null, i: null, aligned: false, flags: [], warnings: [] };
  const tags = parseTagList(sigHeader.value);
  if (!tags) return { ...out, reason: 'signature-syntax-error' };
  for (const r of ['v', 'a', 'b', 'bh', 'd', 'h', 's']) if (!tags[r]) return { ...out, reason: `missing-tag-${r}` };
  Object.assign(out, { d: tags['d']!.toLowerCase(), s: tags['s']!, a: tags['a']!.toLowerCase(), i: tags['i'] ?? null });
  out.aligned = alignment(ctx.fromDomain, out.d);
  if (tags['v'] !== '1') return { ...out, reason: 'incompatible-version' };
  if (out.a === 'rsa-sha1') return { ...out, result: 'policy', reason: 'weak-algorithm' };
  if (!SUPPORTED.has(out.a!)) return { ...out, reason: 'unsupported-algorithm' };
  if (tags['q'] && tags['q'].toLowerCase() !== 'dns/txt') return { ...out, reason: 'unsupported-query-method' };
  const [hc = 'simple', bc = 'simple'] = (tags['c'] ?? 'simple/simple').toLowerCase().split('/');
  if (!['simple', 'relaxed'].includes(hc) || !['simple', 'relaxed'].includes(bc)) return { ...out, reason: 'unsupported-canonicalization' };
  const signed = tags['h']!.split(':').map((x) => x.trim().toLowerCase());
  if (!signed.includes('from')) return { ...out, reason: 'from-not-signed' };
  if (tags['i'] && !(tags['i'].toLowerCase().endsWith('@' + out.d) || tags['i'].toLowerCase().endsWith('.' + out.d))) return { ...out, reason: 'identity-not-in-signing-domain' };
  const nowS = Math.floor(ctx.now / 1000);
  if (tags['t'] && !/^\d+$/.test(tags['t'])) return { ...out, reason: 'invalid-timestamp' };
  if (tags['x']) {
    if (!/^\d+$/.test(tags['x']) || (tags['t'] && +tags['x'] < +tags['t'])) return { ...out, reason: 'invalid-expiration' };
    if (+tags['x'] < nowS) return { ...out, result: 'fail', reason: 'expired' };
  }
  if (tags['t'] && +tags['t'] > nowS + 300) out.warnings.push('signed-in-the-future');

  let records: readonly string[];
  try { records = await ctx.resolveTxt(`${tags['s']}._domainkey.${out.d}`); }
  catch (e) {
    const code = (e as { code?: string } | null)?.code;
    return code === 'ENOTFOUND' || code === 'ENODATA' ? { ...out, reason: 'no-key' } : { ...out, result: 'temperror', reason: 'dns-error' };
  }
  const recs = records.filter((r) => /(^|;)\s*p\s*=/.test(r));
  if (recs.length !== 1) return { ...out, reason: recs.length > 0 ? 'multiple-key-records' : 'no-key' };
  const key = keyFromRecord(recs[0]!, ctx);
  if (key.error !== undefined) return { ...out, result: key.error === 'weak-key' ? 'policy' : 'neutral', reason: key.error };
  if (key.hashes && !key.hashes.includes('sha256')) return { ...out, reason: 'inappropriate-hash-algorithm' };
  if ((key.type === 'ed25519' && out.a !== 'ed25519-sha256') || (key.type === 'rsa' && out.a !== 'rsa-sha256')) return { ...out, reason: 'key-algorithm-mismatch' };
  if (key.testing) out.flags.push('testing-key');
  if (key.bits && key.bits < 2048) out.warnings.push('rsa-key-under-2048');

  let cb = canonBody(body, bc);
  if (tags['l'] !== undefined) {
    if (!/^\d+$/.test(tags['l'])) return { ...out, reason: 'invalid-body-length' };
    const l = +tags['l'];
    const buf = Buffer.from(cb, 'latin1');
    if (l < buf.length) { out.flags.push('body-length-limited'); out.unsignedBytes = buf.length - l; cb = buf.subarray(0, l).toString('latin1'); }
    else if (l > buf.length) return { ...out, result: 'fail', reason: 'body-shorter-than-l' };
  }
  const bh = createHash('sha256').update(Buffer.from(cb, 'latin1')).digest('base64');
  if (bh !== tags['bh']) return { ...out, result: 'fail', reason: 'body-hash-mismatch' };

  const pool = headers.map((h) => ({ h, used: false }));
  let data = '';
  for (const name of signed) {
    for (let k = pool.length - 1; k >= 0; k--) {
      const entry = pool[k]!;
      if (!entry.used && entry.h.lname === name && entry.h !== sigHeader) { entry.used = true; data += canonHeader(entry.h, hc) + CRLF; break; }
    }
  }
  const stripped: OracleHeader = { ...sigHeader, value: sigHeader.value.replace(/(^|;)(\s*b\s*=)[^;]*/, (_m, a: string, b: string) => a + b) };
  stripped.raw = sigHeader.raw.slice(0, sigHeader.raw.indexOf(':') + 1) + stripped.value;
  data += canonHeader(stripped, hc);
  const sig = Buffer.from(tags['b']!, 'base64');
  let ok = false;
  try {
    ok = out.a === 'ed25519-sha256'
      ? cryptoVerify(null, createHash('sha256').update(Buffer.from(data, 'latin1')).digest(), key.key, sig)
      : cryptoVerify('sha256', Buffer.from(data, 'latin1'), key.key, sig);
  } catch { ok = false; }
  if (!ok) return { ...out, result: 'fail', reason: 'bad-signature' };
  // RFC 6376 section 8.2: an l= shorter than the body lets an attacker append unsigned content. Never a plain pass.
  if (out.flags.includes('body-length-limited')) return { ...out, result: 'policy', reason: 'body-length-limit-unsigned-tail' };
  return { ...out, result: 'pass', reason: 'ok' };
}

export async function verifyDkimOracle(raw: Uint8Array | string, options: OracleOptions): Promise<OracleReport> {
  const { headerText, body } = splitMessage(raw);
  const headers = parseHeaders(headerText);
  const ctx: Ctx = { resolveTxt: options.resolveTxt, now: options.now ?? Date.now(), minRsaBits: options.minRsaBits ?? 1024, fromDomain: fromDomain(headers) };
  const sigs = headers.filter((h) => h.lname === 'dkim-signature').slice(0, options.maxSignatures ?? 10);
  if (sigs.length === 0) return { headerFromDomain: ctx.fromDomain, results: [], summary: { result: 'none', aligned: false } };
  const results: OracleSignatureResult[] = [];
  for (const sig of sigs) results.push(await verifyOne(sig, headers, body, ctx));
  const best = results.find((r) => r.result === 'pass' && r.aligned) ?? results.find((r) => r.result === 'pass') ?? results[0]!;
  return { headerFromDomain: ctx.fromDomain, results, summary: { result: best.result, aligned: best.result === 'pass' ? best.aligned !== false : false, d: best.d, reason: best.reason } };
}
