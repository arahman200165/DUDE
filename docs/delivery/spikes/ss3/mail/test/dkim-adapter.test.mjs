import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { verifyDkimMailauth } from '../src/dkim-mailauth-adapter.mjs';
import { verifyDkim } from '../src/dkim-verify.mjs';

// One conformance table, two backends: the recommended mailauth(strict) wrapper and the hand-rolled fallback must agree.
const require = createRequire(import.meta.url);
const { dkimSign } = require('mailauth/lib/dkim/sign');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }), ed = generateKeyPairSync('ed25519');
const pem = (k) => k.privateKey.export({ type: 'pkcs8', format: 'pem' });
const DNS = { 'rsa._domainkey.example.org': `v=DKIM1; k=rsa; p=${rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`, 'ed._domainkey.example.org': `v=DKIM1; k=ed25519; p=${ed.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')}`, 'rsa._domainkey.other.example': `v=DKIM1; k=rsa; p=${rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}` };
const resolveTxt = async (n) => { if (!DNS[n]) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return [DNS[n]]; };
const msg = 'From: a@example.org\r\nTo: b@example.net\r\nSubject: x\r\nDate: Mon, 07 Dec 2026 10:00:00 +0000\r\n\r\nHello world, this is a body.\r\n';
const sign = async (o = {}) => (await dkimSign(msg, { canonicalization: o.c ?? 'relaxed/relaxed', signTime: o.signTime, expires: o.expires, signatureData: [{ signingDomain: o.d ?? 'example.org', selector: o.sel ?? 'rsa', privateKey: pem(o.key ?? rsa), maxBodyLength: o.l }] })).signatures + msg;

for (const [name, fn] of [['mailauth strict wrapper', verifyDkimMailauth], ['hand-rolled', verifyDkim]]) {
  test(`[${name}] conformance table`, async () => {
    const v = (m, o) => fn(m, { resolveTxt, ...o });
    assert.equal((await v(await sign())).summary.result, 'pass');
    assert.equal((await v(await sign({ sel: 'ed', key: ed, c: 'simple/simple' }))).summary.result, 'pass');
    assert.equal((await v((await sign()).replace('Hello world', 'Hello w0rld'))).summary.result, 'fail', 'body tamper');
    assert.equal((await v((await sign()).replace('Subject: x', 'Subject: X'))).summary.result, 'fail', 'header tamper');
    assert.equal((await v(msg)).summary.result, 'none', 'unsigned');
    const other = await v(await sign({ d: 'other.example' }));
    assert.equal(other.summary.result, 'pass'); assert.equal(!!other.summary.aligned, false, 'd= not aligned with From');
    const exp = await sign({ signTime: new Date('2026-12-01T00:00:00Z'), expires: new Date('2026-12-02T00:00:00Z') });
    assert.equal((await v(exp, { now: Date.parse('2026-12-01T12:00:00Z') })).summary.result, 'pass');
    assert.notEqual((await v(exp, { now: Date.parse('2026-12-05T00:00:00Z') })).summary.result, 'pass', 'expired x=');
    const lim = await sign({ c: 'simple/simple', l: 10 });
    assert.equal((await v(lim + 'ATTACKER TEXT\r\n')).summary.result, 'policy', 'l= truncation flagged, never pass');
  });
}
