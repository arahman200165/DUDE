import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkerPool } from '../../workers/worker-pool.js';
import type { WorkerPool, WorkerRunRequest, WorkerRunner } from '../../workers/worker-pool.js';
import { EXTRACTION_MEMORY_MB, EXTRACTION_TIMEOUT_MS, createReadableExtractor } from './extraction-runner.js';
import { buildTestExtractionBundle, testExtractionCommand } from './test-extraction-bundle.js';

const filler = `<p>${'This is a long enough opening paragraph for the article extractor to choose it as content, with commas, and clauses, and more words. '.repeat(6)}</p>`;
const article = (inner = ''): string => `<!doctype html><html lang="en"><head><title>Child Title</title></head><body><article>${filler}${inner}${filler}</article></body></html>`;
const URL_OF_PAGE = 'https://example.com/articles/post';

let bundle = '';
const pools: WorkerPool[] = [];
const root = (): string => mkdtempSync(path.join(os.tmpdir(), 'ss-extract-'));

beforeAll(async () => { bundle = await buildTestExtractionBundle(); }, 120_000);
afterAll(async () => { for (const pool of pools) await pool.shutdown(); });

async function poolOf(): Promise<{ pool: WorkerPool; workDir: string; calls: WorkerRunRequest[]; maxInFlight: () => number; runner: WorkerRunner }> {
  const base = root();
  const pool = createWorkerPool({ scratchRoot: path.join(base, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size: 2 });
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
  return { pool, workDir: path.join(base, 'work'), calls, maxInFlight: () => max, runner };
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('the extraction runner (a real child process of the worker pool)', () => {
  it('has the limits of PD-190', () => {
    expect(EXTRACTION_MEMORY_MB).toBe(256);
    expect(EXTRACTION_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
  });

  it('extracts a page in a child: title, Markdown, and the heap ceiling and kill the pool applies', async () => {
    const { runner, calls, workDir, pool } = await poolOf();
    const extract = createReadableExtractor({ workers: runner, workDir });
    const outcome = await extract({ html: article('<h2>Head</h2><p><a href="/rel">rel</a></p>'), url: URL_OF_PAGE });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.article.title).toBe('Child Title');
    expect(outcome.article.markdown).toContain('## Head');
    expect(outcome.article.markdown).toContain('[rel](https://example.com/rel)');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: 'capture.extract-readable', memoryLimitMb: 256, timeoutMs: EXTRACTION_TIMEOUT_MS });
    expect(pool.activePids()).toEqual([]);
    expect(readdirSync(workDir)).toEqual([]); // the run's directory (page and article files) is removed
  }, 60_000);

  it('refuses a pathological page by the pre-scan WITHOUT starting a child', async () => {
    const { runner, calls, workDir } = await poolOf();
    const extract = createReadableExtractor({ workers: runner, workDir });
    expect(await extract({ html: '<div>'.repeat(500), url: URL_OF_PAGE })).toEqual({ ok: false, reason: 'too-complex', retryable: false });
    expect(await extract({ html: '<br>'.repeat(130_000), url: URL_OF_PAGE })).toEqual({ ok: false, reason: 'too-complex', retryable: false });
    expect(calls).toHaveLength(0);
  });

  it('reports the child\'s own refusals (element count) and a non-article as definite answers', async () => {
    const { runner, workDir } = await poolOf();
    const tight = createReadableExtractor({ workers: runner, workDir, maxElemsToParse: 5 });
    expect(await tight({ html: article('<p>a</p>'.repeat(20)), url: URL_OF_PAGE })).toEqual({ ok: false, reason: 'too-complex', retryable: false });
    const extract = createReadableExtractor({ workers: runner, workDir });
    expect(await extract({ html: '<!doctype html><html><body><p>Sign in</p></body></html>', url: URL_OF_PAGE })).toEqual({ ok: false, reason: 'no-article', retryable: false });
  }, 60_000);

  it('kills a CPU hang at the wall-clock limit (the heap ceiling alone would not) and leaves no process behind', async () => {
    const { runner, pool, workDir } = await poolOf();
    const extract = createReadableExtractor({ workers: runner, workDir, kind: 'test.extract-spin', timeoutMs: 1500 });
    const started = Date.now();
    const pending = extract({ html: article(), url: URL_OF_PAGE });
    let pids: number[] = [];
    for (let waited = 0; pids.length === 0 && waited < 1000; waited += 20) { await new Promise((resolve) => setTimeout(resolve, 20)); pids = pool.activePids(); }
    expect(await pending).toEqual({ ok: false, reason: 'timeout', retryable: false });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(pool.activePids()).toEqual([]);
    for (const pid of pids) expect(alive(pid)).toBe(false);
  }, 60_000);

  it('ends a memory blow-up at the heap ceiling (out-of-memory, not retried)', async () => {
    const { runner, workDir } = await poolOf();
    const extract = createReadableExtractor({ workers: runner, workDir, kind: 'test.extract-blow', memoryLimitMb: 32, timeoutMs: 40_000 });
    expect(await extract({ html: article(), url: URL_OF_PAGE })).toEqual({ ok: false, reason: 'out-of-memory', retryable: false });
  }, 60_000);

  it('reports a crashed child as retryable, and leaves no directory behind', async () => {
    const { runner, workDir } = await poolOf();
    const extract = createReadableExtractor({ workers: runner, workDir, kind: 'test.extract-crash' });
    expect(await extract({ html: article(), url: URL_OF_PAGE })).toEqual({ ok: false, reason: 'crashed', retryable: true });
    expect(existsSync(workDir) ? readdirSync(workDir) : []).toEqual([]);
  }, 60_000);

  it('treats a worker that rejects the job (a kind it does not know) as a retryable failure of the process', async () => {
    const { runner, workDir } = await poolOf();
    const extract = createReadableExtractor({ workers: runner, workDir, kind: 'test.no-such-kind' });
    expect(await extract({ html: article(), url: URL_OF_PAGE })).toEqual({ ok: false, reason: 'crashed', retryable: true });
  }, 60_000);

  it('runs one extraction at a time (concurrency 1) even when several are asked for at once', async () => {
    const { runner, maxInFlight, workDir } = await poolOf();
    const extract = createReadableExtractor({ workers: runner, workDir });
    const outcomes = await Promise.all([1, 2, 3].map((n) => extract({ html: article(`<p>number ${n}</p>`), url: URL_OF_PAGE })));
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(maxInFlight()).toBe(1);
  }, 90_000);

  it('does not start a run that was already aborted', async () => {
    const { runner, calls, workDir } = await poolOf();
    const extract = createReadableExtractor({ workers: runner, workDir });
    const controller = new AbortController();
    controller.abort();
    expect(await extract({ html: article(), url: URL_OF_PAGE, signal: controller.signal })).toEqual({ ok: false, reason: 'unavailable', retryable: true });
    expect(calls).toHaveLength(0);
  });
});
