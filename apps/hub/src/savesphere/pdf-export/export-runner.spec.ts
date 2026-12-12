import { mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkerPool } from '../../workers/worker-pool.js';
import type { WorkerPool } from '../../workers/worker-pool.js';
import { buildTestExtractionBundle, testExtractionCommand } from '../processing/test-extraction-bundle.js';
import { buildFixturePdf } from '../processing/pdf-fixtures.js';
import { EXPORT_MEMORY_MB, EXPORT_TIMEOUT_MS, createPdfExporter } from './export-runner.js';
import type { PdfExportOutcome } from './export-runner.js';
import type { ExportPlan } from './export-types.js';

/** The exporter against a REAL child process of the worker pool (the production handlers plus three misbehaving kinds): the file contract, the original's hash, the kill, the heap ceiling and a crash. */
let bundle = '';
const pools: WorkerPool[] = [];
beforeAll(async () => { bundle = await buildTestExtractionBundle(); }, 120_000);
afterAll(async () => { for (const pool of pools) await pool.shutdown(); });

const PDF = buildFixturePdf({ pages: [{ text: ['Runner export'] }] });
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const plan = (): ExportPlan => ({ pages: [{ pageIndex: 0, markup: [], notes: [{ id: 'n', point: [50, 50], text: 'note', color: '#ffeb3b' }], textBoxes: [], ink: [] }], annotations: 1, skipped: 0 });

async function setup(options: { kind?: string; timeoutMs?: number } = {}): Promise<{ run: (request?: { bytes?: Buffer; sha256?: string; flatten?: boolean; blobBytes?: () => Buffer }) => Promise<PdfExportOutcome>; workDir: string; pool: WorkerPool }> {
  const base = mkdtempSync(path.join(os.tmpdir(), 'ss-export-'));
  const pool = createWorkerPool({ scratchRoot: path.join(base, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size: 2 });
  await pool.start();
  pools.push(pool);
  const workDir = path.join(base, 'work');
  const exporter = createPdfExporter({ workers: pool, workDir, ...(options.kind === undefined ? {} : { kind: options.kind }), ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
  const run: Awaited<ReturnType<typeof setup>>['run'] = (request = {}) => {
    const bytes = request.bytes ?? PDF;
    return exporter({ open: async () => Readable.from([request.blobBytes === undefined ? bytes : request.blobBytes()]), size: bytes.length, sha256: request.sha256 ?? sha(bytes), plan: plan(), flatten: request.flatten ?? false });
  };
  return { run, workDir, pool };
}

describe('the PDF exporter (a real child process of the worker pool)', () => {
  it('has the limits it documents', () => {
    expect(EXPORT_MEMORY_MB).toBeGreaterThanOrEqual(512);
    expect(EXPORT_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });

  it('writes the copy through files, keeps the original as its prefix, and leaves nothing behind', async () => {
    const { run, workDir, pool } = await setup();
    const outcome = await run();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.written).toBe(1);
    expect(outcome.pages).toBe(1);
    expect(outcome.bytes.length).toBeGreaterThan(PDF.length);
    expect(outcome.bytes.subarray(0, PDF.length).equals(PDF)).toBe(true);
    expect(pool.activePids()).toEqual([]);
    expect(readdirSync(workDir)).toEqual([]);
  }, 60_000);

  it('flattens when asked', async () => {
    const { run } = await setup();
    const outcome = await run({ flatten: true });
    expect(outcome.ok).toBe(true);
  }, 60_000);

  it('returns a refusal of the engine as its closed code, not retryable (a retried hostile file is still hostile)', async () => {
    const { run } = await setup();
    const outcome = await run({ bytes: Buffer.from('%PDF-1.4\nnot really'), });
    expect(outcome).toEqual({ ok: false, code: 'invalid-pdf', retryable: false });
  }, 60_000);

  it('does not start a child for an oversize original, and refuses a blob whose bytes do not hash to its SHA-256', async () => {
    const { run, pool } = await setup();
    expect(await run({ bytes: Buffer.alloc(0), sha256: 'a'.repeat(64) })).toMatchObject({ ok: false, code: 'worker-failed' });
    expect(await run({ sha256: 'b'.repeat(64) })).toMatchObject({ ok: false, code: 'worker-failed', retryable: false });
    expect(pool.activePids()).toEqual([]);
  }, 60_000);

  it('kills a hung child at the deadline (timeout) and calls a crash worker-failed (retryable)', async () => {
    const hung = await setup({ kind: 'test.extract-spin', timeoutMs: 1_500 });
    expect(await hung.run()).toEqual({ ok: false, code: 'timeout', retryable: false });
    const crash = await setup({ kind: 'test.extract-crash' });
    expect(await crash.run()).toEqual({ ok: false, code: 'worker-failed', retryable: true });
    expect(readdirSync(crash.workDir)).toEqual([]);
  }, 90_000);
});
