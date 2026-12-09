import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkerPool } from '../../workers/worker-pool.js';
import type { WorkerPool, WorkerRunRequest, WorkerRunner } from '../../workers/worker-pool.js';
import { buildTestExtractionBundle, testExtractionCommand } from '../processing/test-extraction-bundle.js';
import { PNG_BYTES, htmlMessage, multipartMessage, nestedBomb, textMessage } from './mail-fixtures.js';
import { createMailParser } from './mail-parser.js';
import { MAIL_INPUT_MAX_BYTES, MAIL_PARSE_TIMEOUT_MS, MAIL_WORKER_CONCURRENCY, MAIL_WORKER_MEMORY_MB, mailBlobHref } from './mail-types.js';

let bundle = '';
const pools: WorkerPool[] = [];
beforeAll(async () => { bundle = await buildTestExtractionBundle(); }, 120_000);
afterAll(async () => { for (const pool of pools) await pool.shutdown(); });

async function poolOf(size = 2): Promise<{ workDir: string; calls: WorkerRunRequest[]; maxInFlight: () => number; runner: WorkerRunner; pool: WorkerPool }> {
  const base = mkdtempSync(path.join(os.tmpdir(), 'ss-mail-'));
  const pool = createWorkerPool({ scratchRoot: path.join(base, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size });
  await pool.start();
  pools.push(pool);
  const calls: WorkerRunRequest[] = [];
  let inFlight = 0;
  let max = 0;
  const runner: WorkerRunner = {
    run: async (request, options) => {
      calls.push(request);
      inFlight += 1;
      max = Math.max(max, inFlight);
      try { return await pool.run(request, options); } finally { inFlight -= 1; }
    },
    shutdown: () => pool.shutdown(),
  };
  return { workDir: path.join(base, 'work'), calls, maxInFlight: () => max, runner, pool };
}
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

describe('the mail parser (postal-mime in a real child process of the worker pool)', () => {
  it('has the limits of PD-192', () => {
    expect(MAIL_INPUT_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(MAIL_PARSE_TIMEOUT_MS).toBe(15_000);
    expect(MAIL_WORKER_CONCURRENCY).toBeLessThanOrEqual(2);
    expect(MAIL_WORKER_MEMORY_MB).toBeGreaterThan(0);
  });

  it('parses a multipart/alternative message: addresses, subject, date, ids, the text and the converted HTML, and removes its work directory', async () => {
    const { runner, calls, workDir, pool } = await poolOf();
    const parse = createMailParser({ workers: runner, workDir });
    const raw = multipartMessage({
      text: 'plain version', html: '<p>Hello <b>there</b> <a href="https://ok.example/x">link</a></p><script>alert(1)</script>',
      fields: { from: '"Alice Ex" <Alice@Example.TEST>', to: 'save@dude.example.test, Bob <bob@example.test>', subject: 'Plan for Friday', messageId: '<Msg-1@Example.test>', date: 'Tue, 08 Dec 2026 10:00:00 +0000' },
    });
    const outcome = await parse(raw);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.mail).toMatchObject({
      from: { name: 'Alice Ex', address: 'alice@example.test' }, subject: 'Plan for Friday', date: '2026-12-08T10:00:00.000Z', messageId: 'msg-1@example.test',
      inReplyTo: null, references: [], htmlState: 'converted', attachments: [],
    });
    expect(outcome.mail.to.map((a) => a.address)).toEqual(['save@dude.example.test', 'bob@example.test']);
    expect(outcome.mail.text?.trim()).toBe('plain version');
    expect(outcome.mail.body).toEqual({ kind: 'markdown', value: 'Hello **there** [link](https://ok.example/x)' });
    expect(calls[0]).toMatchObject({ kind: 'mail.parse', memoryLimitMb: MAIL_WORKER_MEMORY_MB, timeoutMs: MAIL_PARSE_TIMEOUT_MS });
    expect(pool.activePids()).toEqual([]);
    expect(readdirSync(workDir)).toEqual([]);
  }, 60_000);

  it('returns a text-only message as a plain body', async () => {
    const { runner, workDir } = await poolOf();
    const outcome = await createMailParser({ workers: runner, workDir })(textMessage('just words\n# not a heading', { messageId: '<t@x.test>' }));
    expect(outcome.ok && outcome.mail.body.kind).toBe('plain');
    expect(outcome.ok && outcome.mail.body.value.trim()).toBe(['just words', '# not a heading'].join('\n'));
    expect(outcome.ok && outcome.mail.htmlState).toBe('none');
  }, 60_000);

  it('returns a file attachment with its bytes, size and SHA-256, and a cid: image as a link to its attachment', async () => {
    const { runner, workDir } = await poolOf();
    const parse = createMailParser({ workers: runner, workDir });
    const pdf = new TextEncoder().encode('%PDF-1.4 fake pdf bytes');
    const raw = multipartMessage({
      html: '<p>Look: <img src="cid:Logo-1@x.test" width="40" height="40"></p>',
      files: [{ name: 'report.pdf', type: 'application/pdf', bytes: pdf }],
      inline: [{ cid: 'Logo-1@x.test', name: 'logo.png', type: 'image/png', bytes: PNG_BYTES }],
      fields: { messageId: '<att@x.test>' },
    });
    const outcome = await parse(raw);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const { attachments, body } = outcome.mail;
    expect(attachments).toHaveLength(2);
    const report = attachments.find((a) => a.filename === 'report.pdf')!;
    expect(report).toMatchObject({ mimeType: 'application/pdf', disposition: 'attachment', contentId: null, size: pdf.byteLength, sha256: sha(pdf) });
    expect(Buffer.from(report.content).equals(Buffer.from(pdf))).toBe(true);
    const logo = attachments.find((a) => a.filename === 'logo.png')!;
    expect(logo).toMatchObject({ mimeType: 'image/png', contentId: 'logo-1@x.test', size: PNG_BYTES.byteLength, sha256: sha(PNG_BYTES) });
    expect(Buffer.from(logo.content).equals(Buffer.from(PNG_BYTES))).toBe(true);
    expect(body.value).toContain(`[image: logo.png](${mailBlobHref(sha(PNG_BYTES))})`);
  }, 60_000);

  it('reads the References and In-Reply-To of a reply, normalized', async () => {
    const { runner, workDir } = await poolOf();
    const outcome = await createMailParser({ workers: runner, workDir })(textMessage('re', {
      subject: 'Re: Plan', messageId: '<C@x.test>', inReplyTo: '<B@x.test>', references: '<A@x.test>\r\n <B@x.test>',
    }));
    expect(outcome.ok && outcome.mail).toMatchObject({ messageId: 'c@x.test', inReplyTo: 'b@x.test', references: ['a@x.test', 'b@x.test'] });
  }, 60_000);

  it('keeps only the headers a later step needs (the DKIM signatures and the From family)', async () => {
    const { runner, workDir } = await poolOf();
    const raw = new TextEncoder().encode('DKIM-Signature: v=1; a=rsa-sha256; d=example.test; s=sel; b=abc\r\nFrom: a@example.test\r\nX-Secret: nope\r\nSubject: s\r\nMessage-ID: <h@x.test>\r\n\r\nbody\r\n');
    const outcome = await createMailParser({ workers: runner, workDir })(raw);
    expect(outcome.ok && outcome.mail.headers.map((h) => h.key)).toEqual(['dkim-signature', 'from']);
  }, 60_000);

  it('answers a message the parser rejects (a MIME nesting bomb) with a typed unparseable result that is never retried', async () => {
    const { runner, workDir } = await poolOf();
    const outcome = await createMailParser({ workers: runner, workDir })(nestedBomb(300));
    expect(outcome).toEqual({ ok: false, reason: 'unparseable', retryable: false, detail: 'EMAXNESTINGDEPTH' });
  }, 60_000);

  it('refuses a message over the input cap BEFORE a file is written or a worker starts', async () => {
    const { runner, calls, workDir } = await poolOf();
    const parse = createMailParser({ workers: runner, workDir });
    expect(await parse(new Uint8Array(MAIL_INPUT_MAX_BYTES + 1))).toEqual({ ok: false, reason: 'too-large', retryable: false });
    expect(calls).toHaveLength(0);
    expect(existsSync(workDir)).toBe(false);
    const small = createMailParser({ workers: runner, workDir, inputMaxBytes: 100 });
    expect(await small(textMessage('x'.repeat(200)))).toEqual({ ok: false, reason: 'too-large', retryable: false });
    expect(calls).toHaveLength(0);
  });

  it('parses a message right at the cap (the cap is inclusive)', async () => {
    const { runner, workDir } = await poolOf();
    const outcome = await createMailParser({ workers: runner, workDir, inputMaxBytes: 4096 })(textMessage('x'.repeat(100), { messageId: '<cap@x.test>' }));
    expect(outcome.ok).toBe(true);
  }, 60_000);

  it('kills a hung parse at the wall-clock limit (timeout, not retried) and leaves no process or directory behind', async () => {
    const { runner, pool, workDir } = await poolOf();
    const parse = createMailParser({ workers: runner, workDir, kind: 'test.extract-spin', timeoutMs: 1000 });
    expect(await parse(textMessage('x'))).toEqual({ ok: false, reason: 'timeout', retryable: false });
    expect(pool.activePids()).toEqual([]);
    expect(readdirSync(workDir)).toEqual([]);
  }, 60_000);

  it('ends a memory blow-up at the heap ceiling (out-of-memory, not retried)', async () => {
    const { runner, workDir } = await poolOf();
    const parse = createMailParser({ workers: runner, workDir, kind: 'test.extract-blow', memoryLimitMb: 32, timeoutMs: 40_000 });
    expect(await parse(textMessage('x'))).toEqual({ ok: false, reason: 'out-of-memory', retryable: false });
  }, 60_000);

  it('reports a crashed worker as a retryable failure of the process', async () => {
    const { runner, workDir } = await poolOf();
    expect(await createMailParser({ workers: runner, workDir, kind: 'test.extract-crash' })(textMessage('x'))).toEqual({ ok: false, reason: 'crashed', retryable: true });
  }, 60_000);

  it('runs at most the configured number of parses at once, whatever is asked for', async () => {
    const { runner, maxInFlight, workDir } = await poolOf(3);
    const parse = createMailParser({ workers: runner, workDir, concurrency: 2 });
    const outcomes = await Promise.all([1, 2, 3, 4, 5].map((n) => parse(htmlMessage(`<p>number ${n}</p>`, { messageId: `<n${n}@x.test>` }))));
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(maxInFlight()).toBe(2);
    const { runner: one, maxInFlight: maxOne, workDir: dirOne } = await poolOf(3);
    const serial = createMailParser({ workers: one, workDir: dirOne, concurrency: 1 });
    await Promise.all([1, 2, 3].map((n) => serial(htmlMessage(`<p>n${n}</p>`, { messageId: `<s${n}@x.test>` }))));
    expect(maxOne()).toBe(1);
  }, 90_000);

  it('does not start a parse that was already aborted', async () => {
    const { runner, calls, workDir } = await poolOf();
    const controller = new AbortController();
    controller.abort();
    expect(await createMailParser({ workers: runner, workDir })(textMessage('x'), { signal: controller.signal })).toEqual({ ok: false, reason: 'unavailable', retryable: true });
    expect(calls).toHaveLength(0);
  });
});
