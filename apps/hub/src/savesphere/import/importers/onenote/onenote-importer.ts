import { ArchiveRefusedError } from '../../import-archive.js';
import type { ArchiveEntry, ImportArchive } from '../../import-archive.js';
import type { ImporterContext, ImporterPlugin, StagedAttachmentInput } from '../../importer-types.js';
import { convertOneNotePage } from '../../graph/onenote-html.js';
import type { OneNoteResourceInfo } from '../../graph/onenote-html.js';
import { SNAPSHOT_MANIFEST_MAX_BYTES, SNAPSHOT_MANIFEST_PATH } from '../../graph/graph-snapshot.js';
import type { SnapshotManifest, SnapshotPage } from '../../graph/graph-snapshot.js';
import { attachmentMediaType, cleanTitle, safeFileName, sha256Hex } from '../import-text.js';
import { isRecord, readJsonEntry, textOf } from '../json-input.js';

/**
 * The OneNote importer (32-SS3, Milestone 918, PD-197 importer 3, PD-182, PD-190). OneNote is read through Microsoft Graph, never from a file (`uploadable: false`): the run's fetch (`graph/graph-import.ts`)
 * listed the notebooks, section groups, sections and pages, fetched page HTML and resources under the Graph throttle and handed them over as a snapshot ZIP (`graph/graph-snapshot.ts`), which this parser reads
 * in the memory-limited worker like any archive: the manifest first, then for each page its resources, its ink and its HTML.
 *
 * - **One `note` per page.** The source id is the OneNote page id and the content hash covers the converted text, so a re-run whose page changed is a new VERSION of the same note (the fetch skips a page whose
 *   `lastModifiedDateTime` has not moved since its import was committed). The body is the allowlist conversion of the page HTML (`graph/onenote-html.ts`: tasks, tables, pictures and files as links to the
 *   attachments, positioning ignored).
 * - **Notebooks stay notebooks.** The run's collection is the framework's one root; the notebook is a collection directly under it and every section group and section a collection beneath that, so the
 *   notebook / group / section tree is the collection tree (the same placement as an Evernote notebook).
 * - **Attachments.** A resource the page names becomes an attachment of the note (pictures as `[image: name]` links, PD-182). Ink is a source attachment (`.ink.xml`) only where Graph returned it (best effort,
 *   default off). A resource that could not be stored is the text `(attachment missing)` and the warning `attachment-missing`.
 * - **Report.** A page not fetched yet (the owner finished early) is `pages-not-fetched`, a page Graph could not give (deleted meanwhile, too large) `page-fetch-failed`; both with the count and page ids.
 */
export const ONENOTE_KIND = 'onenote';
const MiB = 1024 * 1024;
const PAGE_HTML_MAX_BYTES = 8 * MiB;
const RESOURCE_MAX_BYTES = 64 * MiB;
const INK_MAX_BYTES = 32 * MiB;
/** Resource bytes held for ONE page while its HTML has not arrived yet. */
const RETAIN_PER_PAGE_BYTES = 256 * MiB;

const isPage = (value: unknown): value is SnapshotPage =>
  isRecord(value) && Number.isInteger(value['n']) && typeof value['id'] === 'string' && value['id'].length > 0 && Array.isArray(value['path'])
  && (value['state'] === 'fetched' || value['state'] === 'failed' || value['state'] === 'not-fetched' || value['state'] === 'unchanged');

function readManifest(value: unknown): SnapshotManifest | null {
  if (!isRecord(value) || value['v'] !== 1 || value['kind'] !== 'onenote' || !Array.isArray(value['pages'])) return null;
  const pages: SnapshotPage[] = [];
  for (const raw of value['pages']) {
    if (!isPage(raw)) continue;
    pages.push({
      n: raw.n, id: raw.id.slice(0, 512), title: textOf(raw.title, 1000) ?? '', path: raw.path.filter((p): p is string => typeof p === 'string').slice(0, 20),
      created: textOf(raw.created, 40), modified: textOf(raw.modified, 40), state: raw.state, ...(typeof raw.detail === 'string' ? { detail: raw.detail.slice(0, 40) } : {}),
      ...(typeof raw.html === 'string' ? { html: raw.html } : {}), ...(typeof raw.ink === 'string' ? { ink: raw.ink } : {}),
      resources: Array.isArray(raw.resources) ? raw.resources.filter((r): r is NonNullable<SnapshotPage['resources']>[number] => isRecord(r) && typeof r.id === 'string' && typeof r.file === 'string') : [],
      missingResources: typeof raw.missingResources === 'number' ? Math.max(0, Math.min(1000, Math.trunc(raw.missingResources))) : 0,
    });
  }
  return { v: 1, kind: 'onenote', account: value['account'] === 'work' ? 'work' : 'personal', accountRef: typeof value['accountRef'] === 'string' ? value['accountRef'] : '', pages };
}

interface Held { files: Map<string, Buffer>; bytes: number; ink: Buffer | null }

const sourceIdOf = (page: SnapshotPage): string => (page.id.length <= 512 && !/[\u0000-\u001f\u007f]/.test(page.id) ? page.id : `p-${sha256Hex(page.id)}`);

async function emitPage(page: SnapshotPage, html: string | null, held: Held | undefined, ctx: ImporterContext): Promise<void> {
  const sourceId = sourceIdOf(page);
  const byId = new Map<string, OneNoteResourceInfo & { bytes: Buffer; mediaType: string }>();
  for (const resource of page.resources ?? []) {
    const bytes = held?.files.get(resource.file);
    if (bytes === undefined) continue;
    byId.set(resource.id, { sha256: sha256Hex(bytes), mediaType: attachmentMediaType(bytes, resource.mediaType), bytes });
  }
  let markdown = '';
  let title = page.title;
  const attachments: StagedAttachmentInput[] = [];
  const attached = new Set<string>();
  if (html !== null) {
    const converted = await convertOneNotePage(html, byId);
    if (converted === null) ctx.warn({ code: 'content-refused', sourceId });
    else {
      markdown = converted.markdown;
      if (title.trim().length === 0 && converted.title !== null) title = converted.title;
      for (const code of converted.warnings) ctx.warn({ code, sourceId });
      for (const { id, name } of converted.used) {
        const resource = byId.get(id);
        if (resource === undefined || attached.has(resource.sha256)) continue;
        attached.add(resource.sha256);
        attachments.push({ name: safeFileName(name, 'attachment'), mediaType: resource.mediaType, data: resource.bytes });
      }
    }
  }
  // The converter already warned for every missing resource its page names; the fetcher's own count covers a page that could not be converted at all.
  if (markdown.length === 0) for (let i = 0; i < (page.missingResources ?? 0); i += 1) ctx.warn({ code: 'attachment-missing', sourceId });
  if (held?.ink !== null && held?.ink !== undefined) {
    attachments.push({ name: safeFileName(`${cleanTitle(title)}.ink.xml`, 'ink.xml'), mediaType: 'application/inkml+xml', data: held.ink });
  }
  const notebook = page.path[0];
  const section = page.path[page.path.length - 1];
  await ctx.emit({
    sourceId, type: 'note', title: cleanTitle(title), ...(markdown.length === 0 ? {} : { body: { format: 'markdown' as const, text: markdown } }),
    collectionPath: page.path, attachments,
    sourceMeta: { onenote: { ...(page.created === null ? {} : { created: page.created }), ...(page.modified === null ? {} : { modified: page.modified }), ...(notebook === undefined ? {} : { notebook: notebook.slice(0, 200) }), ...(section === undefined ? {} : { section: section.slice(0, 200) }) } },
  });
}

export const onenoteImporter: ImporterPlugin = {
  kind: ONENOTE_KIND,
  label: 'OneNote',
  accepts: ['zip'],
  uploadable: false,
  async parse(archive: ImportArchive, ctx: ImporterContext): Promise<void> {
    const iterator = archive.entries();
    const first = await iterator.next();
    if (first.done === true || first.value.path !== SNAPSHOT_MANIFEST_PATH) { ctx.warn({ code: 'entry-unreadable' }); return; }
    const read = await readJsonEntry(first.value, SNAPSHOT_MANIFEST_MAX_BYTES);
    const manifest = read.ok ? readManifest(read.value) : null;
    if (manifest === null) { ctx.warn({ code: 'entry-unreadable' }); return; }
    const pages = new Map<number, SnapshotPage>();
    for (const page of manifest.pages ?? []) pages.set(page.n, page);
    const held = new Map<number, Held>();
    const emitted = new Set<number>();

    for await (const entry of iterator as AsyncIterable<ArchiveEntry>) {
      if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
      const res = /^graph\/res\/(\d{1,9})-(\d{1,5})\.bin$/.exec(entry.path);
      const ink = /^graph\/ink\/(\d{1,9})\.xml$/.exec(entry.path);
      const html = /^graph\/pages\/(\d{1,9})\.html$/.exec(entry.path);
      const n = Number((res ?? ink ?? html)?.[1]);
      const page = pages.get(n);
      if ((res === null && ink === null && html === null) || page === undefined || page.state !== 'fetched') continue;
      if (res !== null || ink !== null) {
        const slot = held.get(n) ?? { files: new Map<string, Buffer>(), bytes: 0, ink: null };
        held.set(n, slot);
        let bytes: Buffer;
        try {
          bytes = await entry.bytes(res !== null ? RESOURCE_MAX_BYTES : INK_MAX_BYTES);
        } catch (error) {
          if (error instanceof ArchiveRefusedError && error.reason === 'entry-too-large') { ctx.warn({ code: 'attachment-too-large', sourceId: sourceIdOf(page) }); continue; }
          throw error;
        }
        if (res === null) { slot.ink = bytes; continue; }
        if (slot.bytes + bytes.length > RETAIN_PER_PAGE_BYTES) { ctx.warn({ code: 'attachment-skipped', sourceId: sourceIdOf(page) }); continue; }
        slot.bytes += bytes.length;
        slot.files.set(entry.path, bytes);
        continue;
      }
      let text: string | null;
      try {
        text = await entry.text(PAGE_HTML_MAX_BYTES);
      } catch (error) {
        if (error instanceof ArchiveRefusedError && error.reason === 'entry-too-large') text = null;
        else throw error;
      }
      emitted.add(n);
      await emitPage(page, text, held.get(n), ctx);
      held.delete(n);
    }

    for (const page of pages.values()) {
      const sourceId = sourceIdOf(page);
      if (page.state === 'not-fetched') ctx.warn({ code: 'pages-not-fetched', sourceId });
      else if (page.state === 'failed') ctx.warn({ code: 'page-fetch-failed', sourceId });
      else if (page.state === 'fetched' && !emitted.has(page.n)) ctx.warn({ code: 'page-fetch-failed', sourceId });
    }
  },
};
