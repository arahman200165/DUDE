// Worker-thread entry: parse one raw message with postal-mime and return a SMALL summary (never the attachment bytes).
import { parentPort, workerData } from 'node:worker_threads';
import v8 from 'node:v8';
import PostalMime from 'postal-mime';

parentPort.on('message', async ({ id, raw, hang, oom }) => {
  if (oom) { const keep = []; for (;;) keep.push(new Array(1e5).fill('x'.repeat(50))); }
  if (hang) { for (;;) { /* synthetic CPU spin: proves the parent's wall-clock kill */ } }
  const t0 = performance.now();
  try {
    const email = await PostalMime.parse(raw, workerData?.parseOptions ?? {});
    const h = v8.getHeapStatistics();
    parentPort.postMessage({
      id, ok: true, ms: performance.now() - t0, heapUsedMb: +(h.used_heap_size / 1048576).toFixed(1),
      summary: {
        subject: email.subject, from: email.from, to: email.to, messageId: email.messageId,
        inReplyTo: email.inReplyTo, references: email.references, textLen: email.text?.length ?? 0,
        text: (email.text ?? '').slice(0, 80), html: (email.html ?? '').slice(0, 120),
        attachments: email.attachments.map((a) => ({ filename: a.filename, mimeType: a.mimeType, disposition: a.disposition,
          contentId: a.contentId, size: a.content?.byteLength ?? a.content?.length ?? 0, related: a.related, rfc822: a.mimeType === 'message/rfc822' })),
      },
    });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, ms: performance.now() - t0, code: err?.code, error: String(err?.message ?? err).slice(0, 160) });
  }
});
