// Hand-rolled DKIM verifier over node:crypto (RFC 6376 + RFC 8463 Ed25519 + RFC 8301 no rsa-sha1). Zero dependencies.
// Public API: verifyDkim(rawMessage, { resolveTxt, now?, minRsaBits?, maxSignatures? })
//   -> { headerFromDomain, results: [{ result, reason, d, s, a, i, aligned, flags, warnings }], summary }
// resolveTxt(name) must resolve to string[] (one entry per TXT record, strings already concatenated) - injected so tests need no network.
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';

const CRLF = '\r\n';
const SUPPORTED = new Set(['rsa-sha256', 'ed25519-sha256']);
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function splitMessage(raw) {
  const s = Buffer.isBuffer(raw) ? raw.toString('latin1') : String(raw);
  const i = s.indexOf(CRLF + CRLF);
  if (i < 0) return { headerText: s.endsWith(CRLF) ? s : s + CRLF, body: '' }; // no body
  return { headerText: s.slice(0, i + 2), body: s.slice(i + 4) };
}

/** Header fields as raw strings (folded lines kept, trailing CRLF removed) in message order. */
export function parseHeaders(headerText) {
  const fields = [];
  for (const line of headerText.split(CRLF)) {
    if (line === '') continue;
    if (/^[ \t]/.test(line) && fields.length) fields[fields.length - 1] += CRLF + line;
    else fields.push(line);
  }
  return fields.map((raw) => { const c = raw.indexOf(':'); return { raw, name: c < 0 ? raw : raw.slice(0, c), lname: (c < 0 ? raw : raw.slice(0, c)).trim().toLowerCase(), value: c < 0 ? '' : raw.slice(c + 1) }; });
}

export function canonBody(body, mode) {
  let b = body;
  if (mode === 'relaxed') {
    b = b.split(CRLF).map((l) => l.replace(/[ \t]+/g, ' ').replace(/ $/, '')).join(CRLF);
    b = b.replace(/(\r\n)+$/, '');            // strip trailing empty lines
    return b === '' ? '' : b + CRLF;          // empty body stays empty; otherwise exactly one CRLF
  }
  b = b.replace(/(\r\n)+$/, '');              // simple: strip trailing empty lines, then one CRLF; empty -> CRLF
  return b + CRLF;
}

export function canonHeader(h, mode) {
  if (mode === 'simple') return h.raw;
  const name = h.name.trim().toLowerCase();
  const value = h.value.replace(/\r\n(?=[ \t])/g, '').replace(/[ \t]+/g, ' ').replace(/^ /, '').replace(/ $/, '');
  return `${name}:${value}`;
}

export function parseTagList(v) {
  const tags = {};
  for (const part of v.split(';')) {
    const t = part.trim(); if (!t) continue;
    const eq = t.indexOf('='); if (eq < 1) return null;
    const k = t.slice(0, eq).trim(); if (k in tags) return null; // duplicate tag = syntax error (RFC 6376 3.2)
    tags[k] = t.slice(eq + 1).replace(/[ \t\r\n]+/g, k === 'b' || k === 'bh' || k === 'h' ? '' : ' ').trim();
  }
  return tags;
}

export function fromDomain(headers) {
  const froms = headers.filter((h) => h.lname === 'from');
  if (froms.length !== 1) return null;                 // 0 or >1 From fields: no single author domain
  const addrs = [...froms[0].value.replace(/"(?:[^"\\]|\\.)*"/g, '').replace(/\([^)]*\)/g, '').matchAll(/<([^<>]+)>|([^\s,<>;:]+@[^\s,<>;:]+)/g)].map((m) => m[1] ?? m[2]);
  const domains = [...new Set(addrs.map((a) => a.slice(a.lastIndexOf('@') + 1).toLowerCase()))];
  return domains.length === 1 ? domains[0] : null;
}

/** DMARC-style alignment, relaxed = one domain is the other or a subdomain of the other (approximation: real DMARC uses the Public Suffix List, add `tldts` for that). */
export function alignment(from, d) {
  if (!from || !d) return false;
  from = from.toLowerCase(); d = d.toLowerCase();
  if (from === d) return 'strict';
  if (from.endsWith('.' + d) || d.endsWith('.' + from)) return 'relaxed';
  return false;
}

function keyFromRecord(rec, { minRsaBits }) {
  const tags = parseTagList(rec.replace(/\s+/g, ' ')) ;
  if (!tags) return { error: 'invalid-key-record' };
  if (tags.v && tags.v !== 'DKIM1') return { error: 'unknown-key-version' };
  const k = (tags.k ?? 'rsa').toLowerCase();
  if (tags.p === undefined) return { error: 'invalid-key-record' };
  if (tags.p === '') return { error: 'key-revoked' };
  if (tags.s && !tags.s.split(':').map((x) => x.trim()).some((x) => x === '*' || x === 'email')) return { error: 'key-not-for-email' };
  const der = Buffer.from(tags.p, 'base64');
  try {
    let key;
    if (k === 'ed25519') { if (der.length !== 32) return { error: 'invalid-key' }; key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, der]), format: 'der', type: 'spki' }); }
    else if (k === 'rsa') { key = createPublicKey({ key: der, format: 'der', type: 'spki' }); const bits = key.asymmetricKeyDetails?.modulusLength ?? 0; if (bits < minRsaBits) return { error: 'weak-key', bits }; }
    else return { error: 'unknown-key-type' };
    return { key, type: k, testing: (tags.t ?? '').split(':').includes('y'), hashes: tags.h ? tags.h.split(':').map((x) => x.trim()) : null, bits: key.asymmetricKeyDetails?.modulusLength };
  } catch { return { error: 'invalid-key' }; }
}

async function verifyOne(sigHeader, idx, headers, body, ctx) {
  const out = { result: 'neutral', reason: '', d: null, s: null, a: null, i: null, aligned: false, flags: [], warnings: [] };
  const tags = parseTagList(sigHeader.value);
  if (!tags) return { ...out, reason: 'signature-syntax-error' };
  for (const r of ['v', 'a', 'b', 'bh', 'd', 'h', 's']) if (!tags[r]) return { ...out, reason: `missing-tag-${r}` };
  Object.assign(out, { d: tags.d.toLowerCase(), s: tags.s, a: tags.a.toLowerCase(), i: tags.i ?? null });
  out.aligned = alignment(ctx.fromDomain, out.d);
  if (tags.v !== '1') return { ...out, reason: 'incompatible-version' };
  if (out.a === 'rsa-sha1') return { ...out, result: 'policy', reason: 'weak-algorithm' };
  if (!SUPPORTED.has(out.a)) return { ...out, reason: 'unsupported-algorithm' };
  if (tags.q && tags.q.toLowerCase() !== 'dns/txt') return { ...out, reason: 'unsupported-query-method' };
  const [hc, bc = 'simple'] = (tags.c ?? 'simple/simple').toLowerCase().split('/');
  if (!['simple', 'relaxed'].includes(hc) || !['simple', 'relaxed'].includes(bc)) return { ...out, reason: 'unsupported-canonicalization' };
  const signed = tags.h.split(':').map((x) => x.trim().toLowerCase());
  if (!signed.includes('from')) return { ...out, reason: 'from-not-signed' };
  if (tags.i && !(tags.i.toLowerCase().endsWith('@' + out.d) || tags.i.toLowerCase().endsWith('.' + out.d))) return { ...out, reason: 'identity-not-in-signing-domain' };
  const nowS = Math.floor(ctx.now / 1000);
  if (tags.t && !/^\d+$/.test(tags.t)) return { ...out, reason: 'invalid-timestamp' };
  if (tags.x) {
    if (!/^\d+$/.test(tags.x) || (tags.t && +tags.x < +tags.t)) return { ...out, reason: 'invalid-expiration' };
    if (+tags.x < nowS) return { ...out, result: 'fail', reason: 'expired' };
  }
  if (tags.t && +tags.t > nowS + 300) out.warnings.push('signed-in-the-future');

  // DNS key
  let records;
  try { records = await ctx.resolveTxt(`${tags.s}._domainkey.${out.d}`); }
  catch (e) { return e?.code === 'ENOTFOUND' || e?.code === 'ENODATA' ? { ...out, reason: 'no-key' } : { ...out, result: 'temperror', reason: 'dns-error' }; }
  const recs = (records ?? []).filter((r) => /(^|;)\s*p\s*=/.test(r));
  if (recs.length !== 1) return { ...out, reason: recs.length ? 'multiple-key-records' : 'no-key' };
  const key = keyFromRecord(recs[0], ctx);
  if (key.error) return { ...out, result: key.error === 'weak-key' ? 'policy' : 'neutral', reason: key.error };
  if (key.hashes && !key.hashes.includes('sha256')) return { ...out, reason: 'inappropriate-hash-algorithm' };
  if (key.type === 'ed25519' && out.a !== 'ed25519-sha256' || key.type === 'rsa' && out.a !== 'rsa-sha256') return { ...out, reason: 'key-algorithm-mismatch' };
  if (key.testing) out.flags.push('testing-key');
  if (key.bits && key.bits < 2048) out.warnings.push('rsa-key-under-2048');

  // body hash (with l=)
  let cb = canonBody(body, bc);
  if (tags.l !== undefined) {
    if (!/^\d+$/.test(tags.l)) return { ...out, reason: 'invalid-body-length' };
    const l = +tags.l;
    const buf = Buffer.from(cb, 'latin1');
    if (l < buf.length) { out.flags.push('body-length-limited'); out.unsignedBytes = buf.length - l; cb = buf.subarray(0, l).toString('latin1'); }
    else if (l > buf.length) return { ...out, result: 'fail', reason: 'body-shorter-than-l' };
  }
  const bh = createHash('sha256').update(Buffer.from(cb, 'latin1')).digest('base64');
  if (bh !== tags.bh) return { ...out, result: 'fail', reason: 'body-hash-mismatch' };

  // header data: select h= headers from the bottom up, each instance once
  const pool = headers.map((h, n) => ({ h, n, used: false }));
  let data = '';
  for (const name of signed) {
    for (let k = pool.length - 1; k >= 0; k--) {
      if (!pool[k].used && pool[k].h.lname === name && pool[k].h !== sigHeader) { pool[k].used = true; data += canonHeader(pool[k].h, hc) + CRLF; break; }
    }
  }
  const stripped = { ...sigHeader, value: sigHeader.value.replace(/(^|;)(\s*b\s*=)[^;]*/, (_, a, b) => a + b) }; // b= tag emptied, the rest untouched
  stripped.raw = sigHeader.raw.slice(0, sigHeader.raw.indexOf(':') + 1) + stripped.value;
  data += canonHeader(stripped, hc); // no trailing CRLF
  const sig = Buffer.from(tags.b, 'base64');
  let ok = false;
  try {
    ok = out.a === 'ed25519-sha256'
      ? cryptoVerify(null, createHash('sha256').update(Buffer.from(data, 'latin1')).digest(), key.key, sig)
      : cryptoVerify('sha256', Buffer.from(data, 'latin1'), key.key, sig);
  } catch { ok = false; }
  if (!ok) return { ...out, result: 'fail', reason: 'bad-signature' };
  // RFC 6376 section 8.2: an l= shorter than the body lets an attacker append unsigned content. Never report plain pass.
  if (out.flags.includes('body-length-limited')) return { ...out, result: 'policy', reason: 'body-length-limit-unsigned-tail' };
  return { ...out, result: 'pass', reason: 'ok' };
}

export async function verifyDkim(raw, { resolveTxt, now = Date.now(), minRsaBits = 1024, maxSignatures = 10 } = {}) {
  if (typeof resolveTxt !== 'function') throw new TypeError('resolveTxt is required');
  const { headerText, body } = splitMessage(raw);
  const headers = parseHeaders(headerText);
  const ctx = { resolveTxt, now, minRsaBits, fromDomain: fromDomain(headers) };
  const sigs = headers.filter((h) => h.lname === 'dkim-signature').slice(0, maxSignatures);
  if (!sigs.length) return { headerFromDomain: ctx.fromDomain, results: [], summary: { result: 'none', aligned: false } };
  const results = [];
  for (let i = 0; i < sigs.length; i++) results.push(await verifyOne(sigs[i], i, headers, body, ctx));
  const best = results.find((r) => r.result === 'pass' && r.aligned) ?? results.find((r) => r.result === 'pass') ?? results[0];
  return { headerFromDomain: ctx.fromDomain, results, summary: { result: best.result, aligned: best.result === 'pass' ? best.aligned : false, d: best.d, reason: best.reason } };
}
