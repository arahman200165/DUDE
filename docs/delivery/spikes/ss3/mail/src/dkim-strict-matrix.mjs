import { generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { verifyDkimMailauth } from './dkim-mailauth-adapter.mjs';
const require = createRequire(import.meta.url);
const { dkimSign } = require('mailauth/lib/dkim/sign');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }), ed = generateKeyPairSync('ed25519');
const pem = (k) => k.privateKey.export({ type: 'pkcs8', format: 'pem' });
const DNS = { 'rsa._domainkey.example.org': `v=DKIM1; k=rsa; p=${rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`, 'ed._domainkey.example.org': `v=DKIM1; k=ed25519; p=${ed.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')}` };
const resolveTxt = async (n) => { if (!DNS[n]) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return [DNS[n]]; };
const msg = 'From: a@example.org\r\nTo: b@example.net\r\nSubject: x\r\n\r\nHello\r\nWorld\r\n';
for (const [c, sel, key] of [['relaxed/relaxed', 'rsa', rsa], ['simple/simple', 'rsa', rsa], ['relaxed/relaxed', 'ed', ed], ['simple/relaxed', 'ed', ed]]) {
  const s = (await dkimSign(msg, { canonicalization: c, signatureData: [{ signingDomain: 'example.org', selector: sel, privateKey: pem(key) }] })).signatures + msg;
  const ok = await verifyDkimMailauth(s, { resolveTxt }); const bad = await verifyDkimMailauth(s.replace('Hello', 'Hell0'), { resolveTxt }); const hdr = await verifyDkimMailauth(s.replace('Subject: x', 'Subject: y'), { resolveTxt });
  console.log(`${sel}/${c}`.padEnd(26), 'valid:', ok.summary.result, 'aligned:', ok.summary.aligned, '| body tamper:', bad.summary.result, '| header tamper:', hdr.summary.result);
}
console.log('unsigned:', (await verifyDkimMailauth(msg, { resolveTxt })).summary.result);
