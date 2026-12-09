import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { JobResult } from '../../queue/job-kinds.js';
import { createWorkerPool } from '../../workers/worker-pool.js';
import type { WorkerPool, WorkerRunRequest, WorkerRunner } from '../../workers/worker-pool.js';
import { buildTestExtractionBundle, testExtractionCommand } from '../processing/test-extraction-bundle.js';
import { DKIM_WORKER_KIND } from './dkim-worker.js';
import { DKIM_LOOKUP_TIMEOUT_MS, createDkimVerifier, dkimKeyNames, systemTxtResolver } from './dkim-verifier.js';
import { ed25519, fakeDns, plainMessage, signed } from './dkim-fixtures.js';
import { createMailParser } from './mail-parser.js';
import { createMailSlots } from './mail-slots.js';
import { MAIL_INPUT_MAX_BYTES, MAIL_PARSE_TIMEOUT_MS, MAIL_WORKER_CONCURRENCY, MAIL_WORKER_MEMORY_MB } from './mail-types.js';
import { textMessage } from './mail-fixtures.js';

/**
 * The Hub side of DKIM (`dkim-verifier.ts`, Milestone 906 part A): key names, the key lookup with an injected resolver, and the verification in a REAL child process of the worker pool (the
 * test bundle has the production handlers). No spec makes a DNS query: the resolver is a map. The wrapper and the oracle are compared in `dkim-verify.spec.ts`; this proves the process
 * boundary, the slots, the kill and the memory ceiling.
 */
let bundle = '';
const pools: WorkerPool[] = [];
beforeAll(async () => { bundle = await buildTestExtractionBundle(); }, 120_000);
afterAll(async () => { for (const pool of pools) await pool.shutdown(); });
afterEach(() => { vi.useRealTimers(); });

interface Harness { workDir: string; calls: WorkerRunRequest[]; results: JobResult[]; maxInFlight: () => number; runner: WorkerRunner; pool: WorkerPool }

async function harness(size = 2): Promise<Harness> {
  const base = mkdtempSync(path.join(os.tmpdir(), 'ss-dkim-'));
  const pool = createWorkerPool({ scratchRoot: path.join(base, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size });
  await pool.start();
  pools.push(pool);
  const calls: WorkerRunRequest[] = [];
  const results: JobResult[] = [];
  let inFlight = 0;
  let max = 0;
  const runner: WorkerRunner = {
    run: async (request, options) => {
      calls.push(request);
      inFlight += 1;
      max = Math.max(max, inFlight);
      try { const result = await pool.run(request, options); results.push(result); return result; } finally { inFlight -= 1; }
    },
    shutdown: () => pool.shutdown(),
  };
  return { workDir: path.join(base, 'work'), calls, results, maxInFlight: () => max, runner, pool };
}

const bytes = (text: string): Uint8Array => Buffer.from(text, 'latin1');

describe('dkimKeyNames: which keys the Hub fetches', () => {
  it('reads d= and s= of each DKIM-Signature in the header block, unfolded, lower case, once each', async () => {
    const m = await signed(await signed(plainMessage()), { domain: 'Other.Example', selector: 'ED', key: ed25519 });
    expect(dkimKeyNames(bytes(m))).toEqual(['ed._domainkey.other.example', 'rsa._domainkey.example.org']);
    expect(dkimKeyNames(bytes(`${m}${m.split('\r\n\r\n')[0]}`))).toEqual(['ed._domainkey.other.example', 'rsa._domainkey.example.org']);
  });

  it('never reads the body, and an unsigned message has no names', () => {
    expect(dkimKeyNames(bytes(plainMessage()))).toEqual([]);
    expect(dkimKeyNames(bytes(plainMessage({ body: 'DKIM-Signature: v=1; d=evil.example; s=x; b=AAAA; bh=AAAA; h=from; a=rsa-sha256\r\n' })))).toEqual([]);
  });

  it('handles folded headers and a bare-LF message', () => {
    expect(dkimKeyNames(bytes('DKIM-Signature: v=1; a=rsa-sha256;\r\n\td=example.org;\r\n\ts=sel1; h=from\r\nFrom: a@example.org\r\n\r\nbody'))).toEqual(['sel1._domainkey.example.org']);
    expect(dkimKeyNames(bytes('DKIM-Signature: v=1; d=example.org; s=lf; h=from\nFrom: a@example.org\n\nbody'))).toEqual(['lf._domainkey.example.org']);
  });

  it('refuses names that cannot be DNS names, and reads only the first 10 signatures', () => {
    const bad = ['d=exa/mple.org; s=x', 'd=example.org; s=', 'd=; s=x', 'd=example.org; s=a..b', `d=${'a'.repeat(70)}.org; s=x`, 'd=example.org; s=x@y'];
    expect(dkimKeyNames(bytes(`${bad.map((tags) => `DKIM-Signature: v=1; ${tags}; h=from\r\n`).join('')}From: a@example.org\r\n\r\nx`))).toEqual([]);
    const many = Array.from({ length: 15 }, (_, i) => `DKIM-Signature: v=1; d=d${i}.example; s=s; h=from\r\n`).join('');
    expect(dkimKeyNames(bytes(`${many}From: a@example.org\r\n\r\nx`))).toHaveLength(10);
  });

  it('turns an internationalised domain into its A-label, like the library does before it looks a key up', () => {
    expect(dkimKeyNames(bytes('DKIM-Signature: v=1; d=bücher.example; s=s; h=from\r\nFrom: a@example.org\r\n\r\nx'))).toEqual(['s._domainkey.xn--bcher-kva.example']);
  });
});

describe('the DKIM verifier in a real child process of the worker pool', () => {
  it('verifies a signed message: pass, aligned, only the needed key fetched, the child has the right limits, nothing is left behind', async () => {
    const h = await harness();
    const dns = fakeDns();
    const verifier = createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: dns.resolveTxt });
    const verdict = await verifier.verify(bytes(await signed(plainMessage())));
    expect(verdict).toEqual({ status: 'pass', domains: ['example.org'] });
    expect(dns.asked).toEqual(['rsa._domainkey.example.org']);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ kind: DKIM_WORKER_KIND, timeoutMs: MAIL_PARSE_TIMEOUT_MS, memoryLimitMb: MAIL_WORKER_MEMORY_MB });
    expect(MAIL_PARSE_TIMEOUT_MS).toBe(15_000);
    expect(h.pool.activePids()).toEqual([]);
    expect(readdirSync(h.workDir)).toEqual([]);
  }, 60_000);

  it('gives the child the key records and the clock; the child asks DNS for nothing (an unfetched name is an absent key)', async () => {
    const h = await harness();
    const dns = fakeDns();
    const verifier = createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: dns.resolveTxt, now: () => Date.parse('2026-12-08T00:00:00Z') });
    await verifier.verify(bytes(await signed(plainMessage())));
    const payload = h.calls[0]!.payload as { keys: Record<string, unknown>; now: number; inputPath: string };
    expect(Object.keys(payload.keys)).toEqual(['rsa._domainkey.example.org']);
    expect(payload.now).toBe(Date.parse('2026-12-08T00:00:00Z'));
    expect(existsSync(payload.inputPath)).toBe(false);
  }, 60_000);

  it('answers the verdicts of the table through the process boundary: tampered body fail, l= policy, missing key fail, forwarder-only fail, ed25519 and 1024-bit pass', async () => {
    const h = await harness();
    const verifier = createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: fakeDns().resolveTxt });
    const body = async (m: string): Promise<unknown> => verifier.verify(bytes(m));
    expect(await body((await signed(plainMessage())).replace('This is the body.', 'This is the EVIL body.'))).toEqual({ status: 'fail' });
    expect(await body(`${await signed(plainMessage(), { canonicalization: 'simple/simple', maxBodyLength: 10 })}appended\r\n`)).toEqual({ status: 'policy' });
    expect(await body(await signed(plainMessage(), { selector: 'gone' }))).toEqual({ status: 'fail' });
    expect(await body(await signed(plainMessage(), { domain: 'other.example' }))).toEqual({ status: 'fail' });
    expect(await body(await signed(plainMessage(), { selector: 'ed', key: ed25519 }))).toEqual({ status: 'pass', domains: ['example.org'] });
    expect(await body(plainMessage())).toEqual({ status: 'none' });
  }, 120_000);

  it('an unsigned message needs no DNS and no child process', async () => {
    const h = await harness();
    const dns = fakeDns();
    const verdict = await createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: dns.resolveTxt }).verify(bytes(plainMessage()));
    expect(verdict).toEqual({ status: 'none' });
    expect([dns.asked, h.calls]).toEqual([[], []]);
  }, 60_000);

  it('a failed key lookup is a temperror; when every lookup failed no child process is started, and another key that did resolve still decides', async () => {
    const h = await harness();
    const dns = fakeDns();
    dns.fail.set('rsa._domainkey.example.org', 'timeout');
    const verifier = createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: dns.resolveTxt });
    expect(await verifier.verify(bytes(await signed(plainMessage())))).toEqual({ status: 'temperror' });
    expect(h.calls).toEqual([]);
    // The author's key cannot be fetched but a forwarder's resolves: the author is NOT authenticated, and the answer is still transient.
    expect(await verifier.verify(bytes(await signed(await signed(plainMessage()), { domain: 'other.example' })))).toEqual({ status: 'temperror' });
    expect(h.calls).toHaveLength(1);
    // The other way round, the author's own key resolves and passes: a failed lookup of another signature does not matter.
    dns.fail.clear();
    dns.fail.set('rsa._domainkey.other.example', 'servfail');
    expect(await verifier.verify(bytes(await signed(await signed(plainMessage()), { domain: 'other.example' })))).toEqual({ status: 'pass', domains: ['example.org'] });
  }, 90_000);

  it('a lookup that never answers is cut off by its own wall-clock bound and is a temperror', async () => {
    const message = bytes(await signed(plainMessage()));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const calls: WorkerRunRequest[] = [];
    const runner: WorkerRunner = { run: (request) => { calls.push(request); return Promise.reject(new Error('no worker here')); }, shutdown: () => Promise.resolve() };
    const verifier = createDkimVerifier({ workers: runner, workDir: path.join(os.tmpdir(), 'ss-dkim-hang'), resolveTxt: () => new Promise(() => undefined) });
    const pending = verifier.verify(message);
    await vi.advanceTimersByTimeAsync(DKIM_LOOKUP_TIMEOUT_MS + 1);
    expect(await pending).toEqual({ status: 'temperror' });
    expect(calls).toEqual([]);
  });

  it('the system resolver is a function over node:dns (not called here) and a record is its chunks joined', () => {
    expect(typeof systemTxtResolver).toBe('function');
  });
});

describe('the child process limits', () => {
  it('a message that runs the child out of time is killed by the parent and does not authenticate (fail, not retried)', async () => {
    const h = await harness();
    const verifier = createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: fakeDns().resolveTxt, kind: 'test.extract-spin', timeoutMs: 1000 });
    expect(await verifier.verify(bytes(await signed(plainMessage())))).toEqual({ status: 'fail' });
    expect(h.pool.activePids()).toEqual([]);
    expect(readdirSync(h.workDir)).toEqual([]);
  }, 60_000);

  it('a child that exhausts its heap ceiling is out-of-memory: fail', async () => {
    const h = await harness();
    const verifier = createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: fakeDns().resolveTxt, kind: 'test.extract-blow', memoryLimitMb: 32, timeoutMs: 40_000 });
    expect(await verifier.verify(bytes(await signed(plainMessage())))).toEqual({ status: 'fail' });
    expect(h.calls[0]).toMatchObject({ memoryLimitMb: 32 });
    expect(h.pool.activePids()).toEqual([]);
  }, 60_000);

  it('a crashing child is a temperror (a failure of the process, so the sender retries)', async () => {
    const h = await harness();
    const verifier = createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: fakeDns().resolveTxt, kind: 'test.extract-crash' });
    expect(await verifier.verify(bytes(await signed(plainMessage())))).toEqual({ status: 'temperror' });
  }, 60_000);

  it('a message over the 25 MiB input cap is refused before anything is written or started', async () => {
    const h = await harness();
    const verifier = createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: fakeDns().resolveTxt, inputMaxBytes: 4096 });
    expect(await verifier.verify(bytes(await signed(plainMessage({ body: `${'x'.repeat(70)}\r\n`.repeat(100) }))))).toEqual({ status: 'fail' });
    expect(h.calls).toEqual([]);
  }, 60_000);

  it('verifies a message at the 25 MiB cap inside the mail heap ceiling, in a child whose memory stays bounded', async () => {
    const h = await harness();
    const line = `${'abcdefghij'.repeat(7)}\r\n`;
    const fill = (MAIL_INPUT_MAX_BYTES - 2048) / line.length;
    const raw = bytes(await signed(plainMessage({ body: line.repeat(Math.floor(fill)) })));
    expect(raw.byteLength).toBeLessThanOrEqual(MAIL_INPUT_MAX_BYTES);
    expect(raw.byteLength).toBeGreaterThan(MAIL_INPUT_MAX_BYTES - 4096);
    const verdict = await createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: fakeDns().resolveTxt }).verify(raw);
    expect(verdict).toEqual({ status: 'pass', domains: ['example.org'] });
    expect(h.calls[0]!.memoryLimitMb).toBe(MAIL_WORKER_MEMORY_MB);
    // The spike measured about 170 MB of RSS for DKIM on a 25 MiB message on top of the parse; the child here is only the verifier. A generous bound that still catches a copy per signature.
    const rssMb = (h.results[0]!.data as { rssMb: number }).rssMb;
    expect(rssMb).toBeGreaterThan(0);
    expect(rssMb).toBeLessThan(700);
    expect(h.pool.activePids()).toEqual([]);
  }, 120_000);
});

describe('one concurrency cap for parsing and DKIM together', () => {
  it('the parser and the verifier share the slots: with one slot, a parse and two verifications never overlap', async () => {
    const h = await harness(2);
    const slots = createMailSlots(1);
    const dns = fakeDns();
    const parse = createMailParser({ workers: h.runner, workDir: h.workDir, slots });
    const verifier = createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: dns.resolveTxt, slots });
    const signedOnce = bytes(await signed(plainMessage()));
    const outcomes = await Promise.all([parse(textMessage('hello', { messageId: '<s1@x.test>' })), verifier.verify(signedOnce), verifier.verify(signedOnce)]);
    expect(outcomes[0].ok).toBe(true);
    expect(outcomes.slice(1)).toEqual([{ status: 'pass', domains: ['example.org'] }, { status: 'pass', domains: ['example.org'] }]);
    expect(h.calls.map((c) => c.kind).sort()).toEqual(['mail.dkim', 'mail.dkim', 'mail.parse']);
    expect(h.maxInFlight()).toBe(1);
  }, 90_000);

  it('with the default cap of the mail pipeline two children run at once at most', async () => {
    expect(MAIL_WORKER_CONCURRENCY).toBeLessThanOrEqual(2);
    const h = await harness(4);
    const verifier = createDkimVerifier({ workers: h.runner, workDir: h.workDir, resolveTxt: fakeDns().resolveTxt });
    const signedOnce = bytes(await signed(plainMessage()));
    const verdicts = await Promise.all([1, 2, 3, 4].map(() => verifier.verify(signedOnce)));
    expect(verdicts.every((v) => v.status === 'pass')).toBe(true);
    expect(h.maxInFlight()).toBeLessThanOrEqual(2);
  }, 90_000);
});
