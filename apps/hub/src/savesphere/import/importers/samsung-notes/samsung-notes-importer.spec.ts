import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { extractDocumentText } from '../../../processing/document-extract.js';
import type { DocumentExtractor, DocumentRequest } from '../../../processing/document-extractor.js';
import { createExtractTextService, extractTextJob } from '../../../processing/extract-text-service.js';
import { buildFixturePdf } from '../../../processing/pdf-fixtures.js';
import { importerWorld } from '../importer-fixtures.js';
import type { ImporterWorld } from '../importer-fixtures.js';
import { mixedNotePdf, samsungNotesZip, textNotePdf } from './samsung-fixtures.js';

const worlds: ImporterWorld[] = [];
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });
const KIND = 'samsung-notes-pdf';
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function world(): ImporterWorld {
  const w = importerWorld();
  worlds.push(w);
  w.fx.attachments.onOriginalStored((event) => { w.queued.push(extractTextJob(event.attachmentId)); });
  return w;
}

const inProcess: DocumentExtractor = async (request: DocumentRequest) => {
  const chunks: Buffer[] = [];
  for await (const chunk of await request.open()) chunks.push(Buffer.from(chunk));
  const result = await extractDocumentText({ kind: request.type.kind, bytes: Buffer.concat(chunks), ...(request.type.kind === 'pdf' ? {} : { encoding: request.type.encoding }) });
  if (!result.ok) return { ok: false, reason: result.reason, retryable: false };
  const { ok: _ok, ...document } = result;
  return { ok: true, document };
};

const originalOf = (w: ImporterWorld, itemId: string): { id: string; sha: string; name: string; media: string } => {
  const row = w.fx.rows<{ id: string; blob_sha256: string; name: string; media_type: string }>("SELECT id, blob_sha256, name, media_type FROM attachments WHERE item_id = ? AND role = 'original'", itemId)[0]!;
  return { id: row.id, sha: row.blob_sha256, name: row.name, media: row.media_type };
};

describe('the Samsung Notes PDF importer', () => {
  it('previews a ZIP of PDFs with page counts and how many pages have no text, and warns in closed codes', async () => {
    const w = world();
    const id = await w.previewed(KIND, samsungNotesZip(), 'Samsung Notes.zip');
    const preview = w.service.preview(id);
    expect(preview.types).toEqual({ notes: 0, bookmarks: 0, files: 3 });
    const byTitle = new Map(preview.sample.map((s) => [s.title, s]));
    expect(byTitle.get('Meeting notes')?.pages).toEqual({ total: 2, withoutText: 0 });
    expect(byTitle.get('Sketch pad')?.pages).toEqual({ total: 3, withoutText: 3 });
    expect(byTitle.get('Mixed')?.pages).toEqual({ total: 2, withoutText: 1 });
    expect(byTitle.get('Mixed')?.collectionPath).toEqual(['Ideas']);
    const warnings = Object.fromEntries(w.run(id).warnings.map((x) => [x.code, x.count]));
    expect(warnings).toEqual({ 'entry-skipped': 1, 'pages-without-text': 2 });
    // Nothing is written to the library before the commit.
    expect(w.titles()).toEqual([]);
  }, 60_000);

  it('commits one file item per PDF with the PDF byte for byte as the original, the title from the file name and the facts in source_meta', async () => {
    const w = world();
    const id = await w.previewed(KIND, samsungNotesZip(), 'Samsung Notes.zip');
    await w.commit(id);
    expect(w.run(id).commit).toMatchObject({ created: 3, failed: 0 });
    const note = w.itemByTitle('Meeting notes');
    expect(note.type).toBe('file');
    const original = originalOf(w, note.id);
    expect(original).toMatchObject({ sha: sha(textNotePdf()), name: 'Meeting notes.pdf', media: 'application/pdf' });
    const meta = JSON.parse((w.fx.rows<{ source_meta: string }>('SELECT source_meta FROM items WHERE id = ?', note.id)[0]!).source_meta) as { source: { sha256: string; pdf: Record<string, unknown> }; import: { sourceId: string } };
    expect(meta.import.sourceId).toBe(sha(textNotePdf()));
    expect(meta.source.pdf).toEqual({ pages: 2, pagesWithoutText: 0, title: 'Planning (metadata title)', created: '2024-01-05T10:15:00.000Z', modified: '2024-01-06T12:15:00.000Z' });
    expect(w.itemByTitle('Sketch pad').type).toBe('file');
  }, 60_000);

  it('queues the text extraction after the commit; running it makes the PDFs searchable and flags the pages awaiting recognition', async () => {
    const w = world();
    const id = await w.previewed(KIND, samsungNotesZip(), 'Samsung Notes.zip');
    expect(w.queued.filter((j) => j.kind === 'capture.extract-text')).toEqual([]); // nothing at parse or preview
    await w.commit(id);
    const jobs = w.queued.filter((j) => j.kind === 'capture.extract-text');
    expect(jobs).toHaveLength(3);
    const service = createExtractTextService(w.fx.ctx, { blobs: w.fx.blobs, extract: inProcess });
    for (const job of jobs) await service.run(job.payload, 1);
    const hits = (q: string): string[] => w.fx.search.search({ q }).results.map((r) => r.item.title);
    expect(hits('lighthouse')).toEqual(['Meeting notes']);
    expect(hits('pelican')).toEqual(['Mixed']);
    expect(w.fx.items.get(w.itemByTitle('Sketch pad').id)).toMatchObject({ awaitingTextRecognition: true });
    expect(w.fx.items.get(w.itemByTitle('Mixed').id)).toMatchObject({ awaitingTextRecognition: true });
    expect(w.fx.items.get(w.itemByTitle('Meeting notes').id)).not.toHaveProperty('awaitingTextRecognition');
  }, 90_000);

  it('a re-run of the same export imports nothing new and queues no extraction; an edited PDF is one new item', async () => {
    const w = world();
    await w.commit(await w.previewed(KIND, samsungNotesZip(), 'Samsung Notes.zip'));
    const jobsAfterFirst = w.queued.filter((j) => j.kind === 'capture.extract-text').length;
    const again = await w.previewed(KIND, samsungNotesZip(), 'Samsung Notes.zip');
    expect(w.service.preview(again).plan).toEqual({ create: 0, newVersion: 0, unchanged: 3 });
    await w.commit(again);
    expect(w.fx.rows('SELECT id FROM items WHERE type = ?', 'file')).toHaveLength(3);
    expect(w.queued.filter((j) => j.kind === 'capture.extract-text')).toHaveLength(jobsAfterFirst);
    const changed = await w.previewed(KIND, samsungNotesZip(true), 'Samsung Notes.zip');
    expect(w.service.preview(changed).plan).toEqual({ create: 1, newVersion: 0, unchanged: 2 });
    await w.commit(changed);
    expect(w.fx.rows('SELECT id FROM items WHERE type = ?', 'file')).toHaveLength(4);
    expect(w.queued.filter((j) => j.kind === 'capture.extract-text')).toHaveLength(jobsAfterFirst + 1);
  }, 90_000);

  it('accepts one PDF upload and titles it from the file name', async () => {
    const w = world();
    const id = await w.previewed(KIND, mixedNotePdf(), 'Quick sketch.pdf');
    expect(w.service.preview(id).sample).toMatchObject([{ type: 'file', pages: { total: 2, withoutText: 1 } }]);
    await w.commit(id);
    expect(w.fx.rows<{ type: string }>('SELECT type FROM items WHERE title = ?', 'Quick sketch')).toEqual([{ type: 'file' }]);
  }, 60_000);

  it('imports a PDF pdfjs cannot read (damaged, encrypted-like) as a file with a warning and no page counts', async () => {
    const w = world();
    const whole = buildFixturePdf({ pages: [{ text: ['hello there'] }] });
    const id = await w.previewed(KIND, whole.subarray(0, Math.floor(whole.length / 2)), 'Broken.pdf');
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['pdf-text-unreadable']);
    expect(w.service.preview(id).sample[0]).not.toHaveProperty('pages');
    await w.commit(id);
    expect(w.itemByTitle('Broken').type).toBe('file');
  }, 60_000);

  it('skips what is not a PDF by its bytes, whatever its name says, and reports it', async () => {
    const w = world();
    const id = await w.previewed(KIND, new TextEncoder().encode('this is plain text, not a PDF'), 'liar.pdf');
    expect(w.run(id).warnings.map((x) => x.code)).toEqual(['entry-skipped']);
    expect(w.service.preview(id).types).toEqual({ notes: 0, bookmarks: 0, files: 0 });
  }, 60_000);
});
