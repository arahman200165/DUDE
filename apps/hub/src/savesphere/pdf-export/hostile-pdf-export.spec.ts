import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { SAVESPHERE_PDF_EXPORT_ERROR_CODES } from '@dude-devtools/contracts/hub';
import { AnnotationLayer } from '@dude-devtools/savesphere-pdf/annotations';
import { createWorkerPool } from '../../workers/worker-pool.js';
import type { WorkerPool } from '../../workers/worker-pool.js';
import { buildTestExtractionBundle, testExtractionCommand } from '../processing/test-extraction-bundle.js';
import { buildFixturePdf } from '../processing/pdf-fixtures.js';
import { exportAnnotatedPdf } from './export-engine.js';
import { buildExportPlan } from './export-plan.js';
import { createPdfExporter } from './export-runner.js';
import type { ExportPlan, PlanPage } from './export-types.js';
import { hostilePdfCorpus, truncations } from './hostile-pdfs.js';

/**
 * Track B suite: hostile PDFs against the Hub export engine and worker (32-SS4, Milestone 982, PD-227, PD-236). Every file of the corpus gets a file or a CLOSED error code, in both modes, inside a wall-clock
 * budget, with no exception out of the engine; a file the engine does write keeps the original as a byte prefix (incremental). The viewer side of the same list is in `packages/savesphere-pdf`.
 */
const CLOSED_CODES: ReadonlySet<string> = new Set(SAVESPHERE_PDF_EXPORT_ERROR_CODES);
const DATE = new Date('2026-12-12T10:00:00Z');
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const page = (pageIndex: number, part: Partial<PlanPage> = {}): PlanPage => ({ pageIndex, markup: [], notes: [], textBoxes: [], ink: [], ...part });
/** Notes, a text box and a stroke on page 0: enough to touch `/Annots`, fonts, content streams and the Flatten path of whatever page 0 is. */
const plan = (): ExportPlan => ({
  pages: [page(0, {
    notes: [{ id: 'n', point: [50, 50], text: 'note', color: '#ffeb3b' }],
    textBoxes: [{ id: 't', x: 60, y: 300, width: 120, height: 30, fontSize: 10, text: 'box', color: '#000000' }],
    ink: [{ id: 'k', size: 2, color: '#ff0000', highlighter: false, points: [[10, 10], [60, 80], [120, 20]] }],
  })],
  annotations: 3,
  skipped: 0,
});

/** The per-file wall-clock budget of the in-process engine; the worker's own kill is 120 s and is specced against a real child below. */
const BUDGET_MS = 45_000;

describe('hostile PDFs: the engine answers a file or a closed code, never throws, never hangs', () => {
  const corpus = [...hostilePdfCorpus(), ...truncations()];

  it.each(corpus.map((entry) => [entry.name, entry] as const))('%s', async (_name, entry) => {
    for (const flatten of [false, true]) {
      const input = entry.bytes();
      const before = sha(input);
      const started = Date.now();
      const result = await exportAnnotatedPdf(input, plan(), { flatten, date: DATE });
      expect(Date.now() - started, `${entry.name} (flatten ${flatten})`).toBeLessThan(BUDGET_MS);
      expect(sha(input), 'the input bytes are never modified in place').toBe(before);
      if (result.ok) {
        expect(result.bytes.length).toBeGreaterThan(0);
        if (!flatten) expect(Buffer.from(result.bytes.subarray(0, input.length)).equals(input), 'the original is a byte prefix').toBe(true);
      } else {
        expect(CLOSED_CODES.has(result.code), `${result.code} is not a closed code`).toBe(true);
      }
    }
  }, 120_000);

  it('refuses the files the engine must not even try (bombs, deep nesting, too many pages) with the code the limits name', async () => {
    const byName = (needle: string) => corpus.find((entry) => entry.name.includes(needle))!;
    const code = async (name: string, flatten = false): Promise<string> => {
      const result = await exportAnnotatedPdf(byName(name).bytes(), plan(), { flatten, date: DATE });
      return result.ok ? 'ok' : result.code;
    };
    expect(await code('content stream bomb')).toBe('invalid-pdf');
    expect(await code('object stream bomb')).toBe('invalid-pdf');
    expect(await code('huge array of one reference')).toBe('too-large');
    expect(await code('header only', true)).toBe('invalid-pdf');
    expect(await code('truncated at 5 percent')).toBe('invalid-pdf');
    expect(await code('header followed by binary noise')).toBe('invalid-pdf');
  }, 120_000);

  it('keeps hostile actions and attachments inert: a file with JavaScript, Launch and an embedded executable is exported as bytes, never opened or run', async () => {
    for (const needle of ['JavaScript and Launch', 'embedded executable']) {
      const input = corpus.find((entry) => entry.name.includes(needle))!.bytes();
      const result = await exportAnnotatedPdf(input, plan(), { flatten: false, date: DATE });
      expect(result.ok, needle).toBe(true);
      if (!result.ok) continue;
      // The increment adds our annotations; the actions and the attachment stay exactly where they were, in the original prefix.
      expect(Buffer.from(result.bytes.subarray(0, input.length)).equals(input)).toBe(true);
      // A changed catalog or page is re-written whole by the increment, so the hostile entries may appear again; the engine must never add one of its own.
      const count = (bytes: Uint8Array, word: string): number => Buffer.from(bytes).toString('latin1').split(word).length - 1;
      const added = result.bytes.subarray(input.length);
      for (const word of ['/JavaScript', '/Launch', '/EmbeddedFile', '/OpenAction', '/URI']) expect(count(added, word), `${needle}: ${word}`).toBeLessThanOrEqual(count(input, word));
    }
  }, 60_000);
});

describe('hostile layer documents: the plan and the engine stay inside their bounds', () => {
  const penStroke = (id: string, points: number, x = 0, y = 0) => ({
    id, tool: 'pen' as const, brush: 'pressure-pen' as const, size: 2, color: '#112233', startTime: 1, points: Array.from({ length: points }, (_, i) => ({ x: x + i * 0.5, y: y + (i % 17), t: i, pressure: 0.5, tilt: 0, orientation: 0 })),
  });

  it('a page of ink at the ink ceiling (thousands of strokes, tens of thousands of points) exports in bounded time with a bounded InkList', async () => {
    const doc = new Y.Doc();
    const layer = new AnnotationLayer(doc, { newId: () => 'unused' });
    const store = layer.pageInk(0);
    for (let from = 0; from < 3_000; from += 400) {
      store.addMany(Array.from({ length: Math.min(400, 3_000 - from) }, (_, i) => penStroke(`s${from + i}`, 60, (from + i) % 100, Math.floor((from + i) / 100) * 4)));
    }
    const built = buildExportPlan(doc);
    expect(built.pages[0]!.ink).toHaveLength(3_000);
    const input = buildFixturePdf({ pages: [{ text: ['one'] }] });
    const started = Date.now();
    const result = await exportAnnotatedPdf(input, built, { flatten: false, date: DATE });
    expect(Date.now() - started).toBeLessThan(BUDGET_MS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Strokes of one colour, brush and width are one Ink annotation with one InkList entry per stroke.
    expect(result.written).toBe(1);
    expect(Buffer.from(result.bytes.subarray(0, input.length)).equals(input)).toBe(true);
    // The engine thins to its per-page point budget: the file does not grow with the hostile point count.
    expect(result.bytes.length - input.length).toBeLessThan(12 * 1024 * 1024);
  }, 120_000);

  it('a stroke whose points or placing transform are not finite, and an entry that is not a stroke at all, are skipped, not exported', async () => {
    const doc = new Y.Doc();
    const layer = new AnnotationLayer(doc, { newId: () => 'unused' });
    layer.pageInk(0).add({ ...penStroke('ok', 8, 10, 10) });
    layer.pageInk(0).add({ ...penStroke('inf', 8, 10, 10), transform: [1e308, 0, 0, 1e308, 1e308, 1e308] });
    doc.transact(() => {
      const raw = new Y.Map<unknown>();
      raw.set('d', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]));
      doc.getMap<Y.Map<unknown>>('ink:pg0').set('corrupt', raw as Y.Map<unknown>);
      doc.getMap<unknown>('ink:pg0').set('plain', 'not a map');
    });
    const built = buildExportPlan(doc);
    expect(built.pages[0]!.ink.map((s) => s.id)).toEqual(['ok']);
    expect(built.skipped).toBeGreaterThanOrEqual(1);
    const result = await exportAnnotatedPdf(buildFixturePdf({ pages: [{ text: ['one'] }] }), built, { flatten: true, date: DATE });
    expect(result.ok).toBe(true);
  }, 60_000);

  it('a layer that names pages the file does not have, at the model ceiling, is a warning per page and writes the rest', async () => {
    const doc = new Y.Doc();
    const layer = new AnnotationLayer(doc, { newId: (() => { let n = 0; return () => `c${(n += 1)}`; })() });
    for (const pageIndex of [0, 5, 9_999]) layer.addComment({ pageIndex, target: { point: [10, 10] }, text: `page ${pageIndex}` });
    const built = buildExportPlan(doc);
    const result = await exportAnnotatedPdf(buildFixturePdf({ pages: [{ text: ['one'] }] }), built, { flatten: false, date: DATE });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.written).toBe(1);
    expect(result.warnings.map((w) => w.code)).toEqual(['page-out-of-range', 'page-out-of-range']);
  });
});

describe('hostile PDFs through a real worker child', () => {
  let bundle = '';
  const pools: WorkerPool[] = [];
  beforeAll(async () => { bundle = await buildTestExtractionBundle(); }, 120_000);
  afterAll(async () => { for (const pool of pools) await pool.shutdown(); });

  async function exporterOf(): Promise<{ run: (bytes: Buffer, flatten?: boolean) => ReturnType<ReturnType<typeof createPdfExporter>>; workDir: string; pool: WorkerPool }> {
    const base = mkdtempSync(path.join(os.tmpdir(), 'ss-hostile-export-'));
    const pool = createWorkerPool({ scratchRoot: path.join(base, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size: 2 });
    await pool.start();
    pools.push(pool);
    const workDir = path.join(base, 'work');
    const exporter = createPdfExporter({ workers: pool, workDir });
    return { run: (bytes, flatten = false) => exporter({ open: async () => Readable.from([bytes]), size: bytes.length, sha256: sha(bytes), plan: plan(), flatten }), workDir, pool };
  }

  it('answers each hostile file with a closed code or a copy, never retryable for a refusal, and leaves no child and no file behind', async () => {
    const { run, workDir, pool } = await exporterOf();
    const pick = ['object stream bomb', 'content stream bomb', 'array nested fifty thousand deep', 'dictionary nested thousands deep', 'annotation appearance form that draws itself', 'page tree that lists itself', 'truncated at 50 percent'];
    const all = [...hostilePdfCorpus(), ...truncations()];
    for (const needle of pick) {
      const entry = all.find((e) => e.name.includes(needle))!;
      for (const flatten of [false, true]) {
        const outcome = await run(entry.bytes(), flatten);
        if (outcome.ok) continue;
        expect(CLOSED_CODES.has(outcome.code), `${entry.name}: ${outcome.code}`).toBe(true);
        // Only a crashed child may be retried; a hostile file that the engine refuses is still hostile on the second attempt.
        if (outcome.code !== 'worker-failed') expect(outcome.retryable, `${entry.name}: ${outcome.code}`).toBe(false);
      }
    }
    expect(pool.activePids()).toEqual([]);
    expect(readdirSync(workDir)).toEqual([]);
  }, 300_000);
});
