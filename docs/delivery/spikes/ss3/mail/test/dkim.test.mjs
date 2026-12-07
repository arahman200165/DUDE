import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { verifyDkim } from '../src/dkim-verify.mjs';

// Both verifiers are exercised on the SAME messages: the hand-rolled one (src/dkim-verify.mjs) and mailauth's dkimVerify.
// Messages are signed with mailauth's signer, which is independent of the hand-rolled code (cross-validation).
const require = createRequire(import.meta.url);
const { dkimSign } = require('mailauth/lib/dkim/sign');
const { dkimVerify } = require('mailauth/lib/dkim/verify');

// ---- throwaway keys + fake DNS (no network) ----
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsa1024 = generateKeyPairSync('rsa', { modulusLength: 1024 });
const ed = generateKeyPairSync('ed25519');
const pem = (k) => k.privateKey.export({ type: 'pkcs8', format: 'pem' });
const spkiB64 = (k) => k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const edRaw = ed.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
const DNS = new Map([
  ['rsa._domainkey.example.org', `v=DKIM1; k=rsa; p=${spkiB64(rsa)}`],
  ['ed._domainkey.example.org', `v=DKIM1; k=ed25519; p=${edRaw}`],
  ['weak._domainkey.example.org', `v=DKIM1; k=rsa; p=${spkiB64(rsa1024)}`],
  ['rsa._domainkey.other.example', `v=DKIM1; k=rsa; p=${spkiB64(rsa)}`],
  ['rsa._domainkey.mail.example.org', `v=DKIM1; k=rsa; p=${spkiB64(rsa)}`],
]);
const nx = () => { const e = new Error('nx'); e.code = 'ENOTFOUND'; return e; };
const resolveTxt = async (name) => { const r = DNS.get(name.toLowerCase()); if (!r) throw nx(); return [r]; };
const mailauthResolver = async (name, rr) => { assert.equal(rr, 'TXT'); const r = DNS.get(name.toLowerCase()); if (!r) throw nx(); return [[r]]; };

const BODY = 'Hello,\r\n\r\nThis is the body.\r\nSecond line  with   spaces.\r\n';
const MSG = (o = {}) => `From: ${o.from ?? 'Alice <alice@example.org>'}\r\nTo: save@example.net\r\nSubject: Test message\r\nDate: Mon, 07 Dec 2026 10:00:00 +0000\r\nMessage-ID: <m1@example.org>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\n${o.body ?? BODY}`;

async function sign(message, { selector = 'rsa', domain = 'example.org', key = rsa, c = 'relaxed/relaxed', maxBodyLength, ...rest } = {}) {
  const r = await dkimSign(message, { canonicalization: c, ...rest, signatureData: [{ signingDomain: domain, selector, privateKey: pem(key), maxBodyLength }] });
  assert.ok(r.signatures, JSON.stringify(r.errors));
  return r.signatures + message;
}
const mine = async (m, o = {}) => { const r = await verifyDkim(m, { resolveTxt, ...o }); return { result: r.summary.result, aligned: !!r.summary.aligned, reason: r.summary.reason, flags: r.results[0]?.flags ?? [], r }; };
const theirs = async (m, o = {}) => { const r = await dkimVerify(m, { resolver: mailauthResolver, ...o }); const s = r.results[0]?.status; return { result: s?.result, aligned: !!s?.aligned, comment: s?.comment, r }; };
const tamperBody = (m) => m.replace('This is the body.', 'This is the EVIL body.');
const tamperHeader = (m) => m.replace('Subject: Test message', 'Subject: Test messagE');

for (const [label, opts] of [['relaxed/relaxed RSA', {}], ['simple/simple RSA', { c: 'simple/simple' }], ['relaxed/simple RSA', { c: 'relaxed/simple' }], ['simple/relaxed RSA', { c: 'simple/relaxed' }], ['relaxed/relaxed Ed25519', { selector: 'ed', key: ed }], ['simple/simple Ed25519', { selector: 'ed', key: ed, c: 'simple/simple' }]]) {
  test(`valid signature passes: ${label}`, async () => {
    const m = await sign(MSG(), opts);
    const a = await mine(m), b = await theirs(m);
    assert.equal(a.result, 'pass', a.reason); assert.equal(a.aligned, true);
    assert.equal(b.result, 'pass'); assert.equal(b.aligned, true);
  });
}

test('relaxed canonicalization tolerates whitespace rewrap in transit; simple does not', async () => {
  const rel = await sign(MSG(), { c: 'relaxed/relaxed' });
  const mangled = rel.replace('Second line  with   spaces.', 'Second line with spaces.  ').replace('To: save@example.net', 'to:   save@example.net');
  assert.equal((await mine(mangled)).result, 'pass'); assert.equal((await theirs(mangled)).result, 'pass');
  const sim = await sign(MSG(), { c: 'simple/simple' });
  const m2 = sim.replace('Second line  with   spaces.', 'Second line with spaces.');
  assert.equal((await mine(m2)).result, 'fail'); assert.notEqual((await theirs(m2)).result, 'pass');
});

test('trailing blank lines appended in transit do not break the body hash', async () => {
  for (const c of ['simple/simple', 'relaxed/relaxed']) {
    const m = (await sign(MSG(), { c })) + '\r\n\r\n';
    assert.equal((await mine(m)).result, 'pass', c); assert.equal((await theirs(m)).result, 'pass', c);
  }
});

test('body tamper fails (bh mismatch)', async () => {
  const m = tamperBody(await sign(MSG()));
  const a = await mine(m), b = await theirs(m);
  assert.equal(a.result, 'fail'); assert.equal(a.reason, 'body-hash-mismatch');
  assert.notEqual(b.result, 'pass'); assert.match(b.comment, /body hash did not verify/);
  assert.equal((await theirs(m, { strict: true })).result, 'fail'); // default mailauth mode says neutral, strict says fail
});

test('header tamper fails (signature mismatch)', async () => {
  const m = tamperHeader(await sign(MSG()));
  const a = await mine(m), b = await theirs(m);
  assert.equal(a.result, 'fail'); assert.equal(a.reason, 'bad-signature');
  assert.equal(b.result, 'fail');
});

test('unsigned header added after signing still passes; From swap fails', async () => {
  const m = await sign(MSG());
  assert.equal((await mine('X-Added: later\r\n' + m)).result, 'pass');
  assert.equal((await mine(m.replace('From: Alice <alice@example.org>', 'From: Mallory <alice@example.org>'))).result, 'fail');
});

test('expired x= fails; not-yet-expired passes (clock injected)', async () => {
  const m = await sign(MSG(), { signTime: new Date('2026-12-01T00:00:00Z'), expires: new Date('2026-12-02T00:00:00Z') });
  assert.equal((await mine(m, { now: Date.parse('2026-12-01T12:00:00Z') })).result, 'pass');
  const late = await mine(m, { now: Date.parse('2026-12-03T00:00:00Z') });
  assert.equal(late.result, 'fail'); assert.equal(late.reason, 'expired');
  const b = await theirs(m, { curTime: new Date('2026-12-03T00:00:00Z') });
  assert.notEqual(b.result, 'pass'); assert.match(b.comment, /expired/);
});

test('unsigned message reports none', async () => {
  assert.equal((await mine(MSG())).result, 'none');
  assert.equal((await theirs(MSG())).result, 'none');
});

test('d= different from the From domain: pass but aligned=false (alignment is separate)', async () => {
  const m = await sign(MSG(), { domain: 'other.example' });
  const a = await mine(m), b = await theirs(m);
  assert.equal(a.result, 'pass'); assert.equal(a.aligned, false);
  assert.equal(b.result, 'pass'); assert.equal(b.aligned, false);
});

test('d= a subdomain of the From domain is relaxed-aligned', async () => {
  const a = await mine(await sign(MSG(), { domain: 'mail.example.org' }));
  assert.equal(a.result, 'pass'); assert.equal(a.r.results[0].aligned, 'relaxed');
});

test('l= truncation: appended content after a limited signature is flagged, never a plain pass', async () => {
  const limited = await sign(MSG(), { c: 'simple/simple', maxBodyLength: 10 });
  const attack = limited + 'ATTACKER: click https://evil.example/pay now\r\n';
  const a0 = await mine(limited), a1 = await mine(attack);
  assert.equal(a1.result, 'policy'); assert.ok(a1.flags.includes('body-length-limited')); assert.ok(a1.r.results[0].unsignedBytes > 0);
  assert.equal(a0.result, 'policy', 'even the unmodified message is not a plain pass because its tail is unsigned');
  const b = await theirs(attack);
  assert.equal(b.result, 'pass', 'mailauth default mode returns pass for l=');
  assert.ok(b.r.results[0].status.underSized > 0, 'mailauth exposes status.underSized: the caller MUST check it');
});

test('l= larger than the body fails', async () => {
  const forged = (await sign(MSG(), { c: 'simple/simple', maxBodyLength: 10 })).replace(/l=10/, 'l=99999');
  assert.equal((await mine(forged)).result, 'fail');
});

test('missing key is neutral; DNS failure is temperror', async () => {
  const m = await sign(MSG());
  assert.equal((await verifyDkim(m, { resolveTxt: async () => { throw nx(); } })).summary.result, 'neutral');
  assert.equal((await verifyDkim(m, { resolveTxt: async () => { const e = new Error('timeout'); e.code = 'ETIMEOUT'; throw e; } })).summary.result, 'temperror');
});

test('revoked key (empty p=) and weak 1024-bit key policy', async () => {
  DNS.set('rev._domainkey.example.org', 'v=DKIM1; k=rsa; p=');
  assert.equal((await mine(await sign(MSG(), { selector: 'rev' }))).reason, 'key-revoked');
  const weak = await sign(MSG(), { selector: 'weak', key: rsa1024 });
  assert.equal((await mine(weak, { minRsaBits: 2048 })).result, 'policy');
  const dflt = await mine(weak);
  assert.equal(dflt.result, 'pass');
  assert.ok(dflt.r.results[0].warnings.includes('rsa-key-under-2048'));
});

test('multiple signatures: pass if any aligned signature passes (origin + forwarder)', async () => {
  const fwd = await sign(await sign(MSG()), { domain: 'other.example' });
  const a = await mine(fwd);
  assert.equal(a.r.results.length, 2); assert.equal(a.result, 'pass'); assert.equal(a.aligned, true);
  const b = await mine(tamperBody(fwd));
  assert.ok(b.r.results.every((x) => x.result !== 'pass'));
});

test('forwarder-only signature passes but is not aligned (origin signature stripped)', async () => {
  const m = await sign(MSG(), { domain: 'other.example' });
  const a = await mine(m);
  assert.equal(a.result, 'pass'); assert.equal(a.aligned, false);
});

test('duplicate From headers: no single author domain, aligned=false', async () => {
  const a = await mine(await sign('From: a@example.org\r\n' + MSG()));
  assert.equal(a.r.headerFromDomain, null);
  assert.equal(a.aligned, false);
});
