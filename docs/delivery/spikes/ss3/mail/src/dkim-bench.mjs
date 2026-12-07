// Import cost + verify throughput: hand-rolled vs mailauth (same message, injected DNS).
import { generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
const rss = () => Math.round(process.memoryUsage().rss / 1048576);
const r0 = rss(); let t = performance.now();
const { verifyDkim } = await import('./dkim-verify.mjs');
console.log(`hand-rolled import: ${(performance.now() - t).toFixed(0)} ms, rss +${rss() - r0} MB`);
const require = createRequire(import.meta.url);
const r1 = rss(); t = performance.now();
const { dkimVerify } = require('mailauth/lib/dkim/verify'); const { dkimSign } = require('mailauth/lib/dkim/sign');
console.log(`mailauth dkim import: ${(performance.now() - t).toFixed(0)} ms, rss +${rss() - r1} MB`);
const k = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rec = `v=DKIM1; k=rsa; p=${k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`;
for (const [label, size] of [['10 KiB', 10 * 1024], ['5 MiB', 5 * 1024 * 1024], ['25 MiB', 25 * 1024 * 1024]]) {
  const body = ('x'.repeat(76) + '\r\n').repeat(Math.floor(size / 78));
  const msg = `From: a@example.org\r\nSubject: s\r\n\r\n${body}`;
  const signed = (await dkimSign(msg, { canonicalization: 'relaxed/relaxed', signatureData: [{ signingDomain: 'example.org', selector: 'rsa', privateKey: k.privateKey.export({ type: 'pkcs8', format: 'pem' }) }] })).signatures + msg;
  const n = size < 1e6 ? 200 : 3;
  const mem = rss(); let t0 = performance.now();
  for (let i = 0; i < n; i++) { const r = await verifyDkim(signed, { resolveTxt: async () => [rec] }); if (r.summary.result !== 'pass') throw new Error('mine ' + r.summary.reason); }
  const a = (performance.now() - t0) / n;
  t0 = performance.now();
  for (let i = 0; i < n; i++) { const r = await dkimVerify(signed, { resolver: async () => [[rec]] }); if (r.results[0].status.result !== 'pass') throw new Error('theirs'); }
  const b = (performance.now() - t0) / n;
  console.log(`${label.padEnd(7)} hand-rolled ${a.toFixed(2)} ms/verify   mailauth ${b.toFixed(2)} ms/verify   (rss now ${rss()} MB, was ${mem})`);
}
