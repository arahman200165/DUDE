// Worker-thread entry for the real pipeline step: DKIM verify (recommended mailauth wrapper) + postal-mime parse of the SAME bytes.
import { parentPort, workerData } from 'node:worker_threads';
import PostalMime from 'postal-mime';
import { verifyDkimMailauth } from './dkim-mailauth-adapter.mjs';

parentPort.on('message', async ({ raw }) => {
  const t0 = performance.now();
  const resolveTxt = async (name) => { const r = workerData.dns[name]; if (!r) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return [r]; };
  const dkim = await verifyDkimMailauth(raw, { resolveTxt });
  const t1 = performance.now();
  const email = await PostalMime.parse(raw);
  parentPort.postMessage({ dkim: dkim.summary, dkimMs: Math.round(t1 - t0), parseMs: Math.round(performance.now() - t1), subject: email.subject, attachments: email.attachments.map((a) => [a.filename, a.content.byteLength]) });
});
