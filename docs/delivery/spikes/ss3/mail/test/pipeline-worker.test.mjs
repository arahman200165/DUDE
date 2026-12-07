import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { dkimSign } = require('mailauth/lib/dkim/sign');

test('DKIM verify + postal-mime run together inside one resource-limited worker on a ~25 MiB signed message', { timeout: 60_000 }, async () => {
  const k = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const dns = { 'rsa._domainkey.example.org': `v=DKIM1; k=rsa; p=${k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}` };
  const target = 25 * 1024 * 1024 - 2048;
  const b64 = randomBytes(Math.floor((target / 78) * 57)).toString('base64').replace(/.{76}/g, '$&\r\n');
  const msg = `From: a@example.org\r\nTo: save@example.net\r\nSubject: Big signed\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="B"\r\n\r\n--B\r\nContent-Type: text/plain\r\n\r\nhi\r\n--B\r\nContent-Type: application/octet-stream; name="x.bin"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="x.bin"\r\n\r\n${b64}\r\n--B--\r\n`;
  const signed = (await dkimSign(msg, { canonicalization: 'relaxed/relaxed', signatureData: [{ signingDomain: 'example.org', selector: 'rsa', privateKey: k.privateKey.export({ type: 'pkcs8', format: 'pem' }) }] })).signatures + msg;
  assert.ok(Buffer.byteLength(signed) <= 25 * 1024 * 1024);
  const w = new Worker(new URL('../src/mail-pipeline-worker.mjs', import.meta.url), { workerData: { dns }, resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 } });
  const out = await new Promise((res, rej) => { w.once('message', res); w.once('error', rej); w.postMessage({ raw: Buffer.from(signed, 'latin1') }); });
  await w.terminate();
  console.log('pipeline worker:', JSON.stringify({ bytes: Buffer.byteLength(signed), dkim: out.dkim.result, dkimMs: out.dkimMs, parseMs: out.parseMs, att: out.attachments }));
  assert.equal(out.dkim.result, 'pass'); assert.equal(out.dkim.aligned, 'example.org'); assert.equal(out.subject, 'Big signed'); assert.equal(out.attachments[0][0], 'x.bin');
});
