import test from 'node:test';
import assert from 'node:assert/strict';
import { FIXTURES } from '../src/gen-fixtures.mjs';
import { parseInWorker } from '../src/parse-in-worker.mjs';

const run = (name, opts) => { const v = FIXTURES[name](); return parseInWorker(Buffer.isBuffer(v) ? v : Buffer.from(v, 'latin1'), opts); };

test('charsets decode to Unicode', async () => {
  assert.equal((await run('iso-8859-1')).summary.text.trim(), 'Café résumé');
  assert.equal((await run('shift-jis')).summary.text.trim(), 'こんにちは');
  assert.equal((await run('windows-1256')).summary.text.trim(), 'مرحبا');
});
test('RFC 2047 headers decode', async () => {
  const s = (await run('rfc2047-headers')).summary;
  assert.equal(s.from.name, 'Jürgen Müller');
  assert.match(s.subject, /café ok/);
});
test('inline CID image is flagged related and keeps its Content-ID; PDF is an attachment', async () => {
  const a = (await run('inline-cid-pdf')).summary.attachments;
  assert.equal(a.find((x) => x.mimeType === 'image/png').contentId, '<logo@example.org>');
  assert.equal(a.find((x) => x.mimeType === 'application/pdf').filename, 'report.pdf');
});
test('nested message/rfc822 is an attachment', async () => {
  assert.equal((await run('nested-rfc822')).summary.attachments[0].rfc822, true);
});
test('truncated and malformed MIME do not throw', async () => {
  assert.equal((await run('truncated')).status, 'ok');
  assert.equal((await run('malformed')).status, 'ok');
});
test('MIME bombs are rejected by built-in limits, not by the timeout', async () => {
  for (const [n, code] of [['bomb-nested-5000', 'EMAXNESTINGDEPTH'], ['bomb-headers-100k', 'EMAXHEADERSIZE'], ['bomb-wide-100k-parts', 'EMAXPARTCOUNT']]) {
    const r = await run(n, { timeoutMs: 10_000 });
    assert.equal(r.status, 'parse-error', n); assert.equal(r.code, code, n);
  }
});
test('25 MiB message parses', { timeout: 30_000 }, async () => { assert.equal((await run('big-25MiB')).status, 'ok'); });
test('wall-clock timeout kills a stalled worker and the parent survives', async () => {
  const r = await parseInWorker(Buffer.from('x'), { timeoutMs: 500, hang: true });
  assert.equal(r.status, 'timeout');
});
test('heap exhaustion is contained as ERR_WORKER_OUT_OF_MEMORY', async () => {
  const r = await parseInWorker(Buffer.from('x'), { oom: true, timeoutMs: 15_000, resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 } });
  assert.equal(r.status, 'oom');
});
