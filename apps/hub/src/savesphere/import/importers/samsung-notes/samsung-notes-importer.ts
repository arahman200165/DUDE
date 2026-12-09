import type { ImportArchive } from '../../import-archive.js';
import type { ImporterContext, ImporterPlugin } from '../../importer-types.js';
import { extractPdfText } from '../../../processing/pdf-extract.js';
import { cleanTitle, safeFileName, sha256Hex } from '../import-text.js';

/**
 * The Samsung Notes PDF importer (32-SS3, Milestone 917, PD-197 list item 1, PD-198). The input is one or more PDF files (Samsung Notes exports a note as a PDF) or a ZIP of PDFs, any folder depth.
 *
 * - **One `file` item per PDF**, the PDF kept byte for byte as the item's `original`. The source id is the SHA-256 of the file, so a re-run skips an unchanged file (and the same note exported twice is
 *   one item); a note edited and exported again is a new file and so a new item. The title is the file name without `.pdf` (Samsung Notes names the export after the note); a file with no usable name falls back
 *   to the PDF's own title. A ZIP's folders become collections under the run's.
 * - **Provenance in `source_meta.pdf`**: page count, how many pages have no text layer, the PDF's own title, and its creation and modification dates as ISO instants when it has them (`created`, `modified`;
 *   the framework has no field to set an item's own dates, so they stay in `source_meta`). The preview shows the page counts of the sampled items.
 * - **Reading the PDF here is only for those facts.** The pages are counted by the same pdfjs reader the text-extraction job uses (`processing/pdf-extract.ts`), inside this memory-limited parse worker, and the
 *   text is thrown away: the searchable text is made after the commit by the `capture.extract-text` job, which the attachments service queues for every stored original of a file item. Doing it inline would put
 *   a second extraction in the commit's batch and time bound, and the artifact would still need the stored blob's hash.
 * - **Pages with no text layer** (ink, a scan) are reported as the warning `pages-without-text` (one per file) and flagged "awaiting text recognition" once the job has read the file; recognition itself is 32-SS4.
 * - **A PDF pdfjs cannot read** (encrypted, damaged, over the page or decompression ceiling) is still imported, because the file is the point, with the warning `pdf-text-unreadable` and no page counts.
 * - Anything in the archive that is not a PDF (by its first bytes, never its name) is skipped with `entry-skipped`; a PDF over 100 MiB is skipped with `attachment-too-large`.
 */
export const SAMSUNG_PDF_MAX_BYTES = 100 * 1024 * 1024;

const isPdf = (bytes: Uint8Array): boolean => Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024)).includes('%PDF-', 0, 'latin1');
const stemOf = (name: string): string => name.replace(/\.pdf$/i, '');

async function parse(archive: ImportArchive, ctx: ImporterContext): Promise<void> {
  for await (const entry of archive.entries()) {
    if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
    const parts = entry.path.split('/');
    const name = parts[parts.length - 1] ?? '';
    if (parts.some((part) => part.startsWith('.') || part.toLowerCase() === '__macosx')) { for await (const chunk of entry.body()) void chunk; continue; }
    const max = Math.min(SAMSUNG_PDF_MAX_BYTES, ctx.limits.maxAttachmentBytes);
    let bytes: Buffer;
    try {
      bytes = await entry.bytes(max);
    } catch {
      ctx.warn({ code: 'attachment-too-large', sourceId: entry.path });
      continue;
    }
    if (!isPdf(bytes)) { ctx.warn({ code: 'entry-skipped', sourceId: entry.path }); continue; }
    const sha256 = sha256Hex(bytes);
    const pdf: Record<string, unknown> = {};
    const read = await extractPdfText(bytes);
    let metaTitle: string | null = null;
    if (read.ok) {
      const without = read.pageFlags.filter((flag) => flag === 'awaiting-text-recognition').length;
      pdf['pages'] = read.pageCount;
      pdf['pagesWithoutText'] = without;
      if (read.title !== null) { pdf['title'] = read.title; metaTitle = read.title; }
      if (read.created !== null) pdf['created'] = read.created;
      if (read.modified !== null) pdf['modified'] = read.modified;
      if (without > 0) ctx.warn({ code: 'pages-without-text', sourceId: sha256 });
    } else {
      pdf['unreadable'] = read.reason;
      ctx.warn({ code: 'pdf-text-unreadable', sourceId: sha256 });
    }
    const stem = stemOf(name).trim();
    await ctx.emit({
      sourceId: sha256,
      type: 'file',
      title: cleanTitle(stem.length > 0 ? stem : metaTitle ?? 'Untitled'),
      collectionPath: parts.slice(0, -1),
      sourceMeta: { path: entry.path, name, size: bytes.length, sha256, pdf },
      attachments: [{ name: safeFileName(name, 'note.pdf'), mediaType: 'application/pdf', role: 'original', data: bytes }],
    });
  }
}

export const samsungNotesImporter: ImporterPlugin = { kind: 'samsung-notes-pdf', label: 'Samsung Notes PDF', accepts: ['zip', 'file'], parse };
