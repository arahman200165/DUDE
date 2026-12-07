import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { OWNER_PRINCIPAL } from '../attachments-fixture.js';
import { OWNER } from '../notes-fixture.js';
import { SafeFetchError } from '../../net/safe-fetch/index.js';
import type { BlockReason, SafeFetch, SafeFetchOptions, SafeFetchResult } from '../../net/safe-fetch/index.js';
import type { EnqueueInput } from '../../queue/job-queue.js';
import { nextKey, openCaptureFixture } from '../capture/capture-fixture.js';
import type { CaptureFixture } from '../capture/capture-fixture.js';
import { createLinkFetchService } from '../capture/link-fetch-service.js';
import type { LinkFetchService } from '../capture/link-fetch-service.js';
import { DERIVED_ORDINAL_BASE, SNAPSHOT_PASSAGE_KIND, markdownToPassages } from './derived-passages.js';
import type { ExtractionRequest, ReadableExtractor } from './extraction-runner.js';
import { extractReadable } from './readable-extract.js';
import {
  READABLE_PROCESSOR, READABLE_PROCESSOR_VERSION, READABLE_TEXT_KIND, READABLE_TEXT_MAX_ATTEMPTS, SNAPSHOT_TRUNCATION_MARKER, clipSnapshot, createReadableTextService, isMetadataOnlyHost, readableTextJob,
} from './readable-text-service.js';
import type { ReadableTextService } from './readable-text-service.js';

const sentence = (word: string): string => `<p>${`The ${word} was the subject of a long and careful report, with commas, and clauses, and more words about the ${word}. `.repeat(6)}</p>`;
const pageOf = (word: string, extra = ''): Buffer => Buffer.from(`<!doctype html><html lang="en"><head><title>About the ${word}</title></head><body><article>${sentence(word)}${extra}${sentence(word)}</article></body></html>`);
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

type Reply = Partial<SafeFetchResult> | SafeFetchError | { blocked: BlockReason; host: string; hop: number };
interface Harness {
  fx: CaptureFixture;
  service: ReadableTextService;
  links: LinkFetchService;
  queued: EnqueueInput[];
  asked: string[];
  extracted: ExtractionRequest[];
  routes: Map<string, Reply>;
}

const open: CaptureFixture[] = [];
afterEach(() => { while (open.length > 0) open.pop()!.close(); });

/** The in-process stand-in for the child-process extractor: the real DOM, Readability and converter, without the process. */
const inProcess = (seen: ExtractionRequest[], override?: (request: ExtractionRequest) => ReturnType<ReadableExtractor> | undefined): ReadableExtractor => async (request) => {
  seen.push(request);
  const overridden = override?.(request);
  if (overridden !== undefined) return overridden;
  const result = await extractReadable(request.html, { url: request.url });
  return result.ok ? { ok: true, article: result.article } : { ok: false, reason: result.reason, retryable: false };
};

function start(options: { extract?: ReadableExtractor | 'none'; withExtract?: (request: ExtractionRequest) => ReturnType<ReadableExtractor> | undefined } = {}): Harness {
  const queued: EnqueueInput[] = [];
  const holder: { links?: LinkFetchService } = {};
  const fx = openCaptureFixture({ onBookmarkCreated: (itemId) => holder.links?.onBookmarkCreated(itemId) });
  open.push(fx);
  const asked: string[] = [];
  const extracted: ExtractionRequest[] = [];
  const routes = new Map<string, Reply>();
  const fetch: SafeFetch = async (url: string, fetchOptions: SafeFetchOptions = {}) => {
    asked.push(url);
    const reply = routes.get(url);
    if (reply === undefined) throw new SafeFetchError('dns');
    if (reply instanceof SafeFetchError) { fetchOptions.onBlocked?.({ reason: reply.reason, host: 'unknown.test', hop: 0 }); throw reply; }
    if ('blocked' in reply) { fetchOptions.onBlocked?.({ reason: reply.blocked, host: reply.host, hop: reply.hop }); throw new SafeFetchError(reply.blocked, reply.hop); }
    if (fetchOptions.accept !== undefined && !fetchOptions.accept(reply.contentType ?? 'text/html')) throw new SafeFetchError('content-type');
    return { status: 200, finalUrl: url, contentType: 'text/html; charset=utf-8', body: Buffer.alloc(0), redirects: 0, hops: [], ...reply };
  };
  const links = createLinkFetchService(fx.ctx, { items: fx.items, capture: fx.capture, fetch, blobs: fx.blobs, enqueue: (input) => { queued.push(input); return { id: `job-${queued.length}`, created: true }; } });
  holder.links = links;
  const extract = options.extract === 'none' ? undefined : options.extract ?? inProcess(extracted, options.withExtract);
  const service = createReadableTextService(fx.ctx, {
    blobs: fx.blobs, fetch, ...(extract === undefined ? {} : { extract }),
    settings: () => links.getSettings(),
  });
  return { fx, service, links, queued, asked, extracted, routes };
}

const caller = { actor: OWNER, principal: OWNER_PRINCIPAL };
const save = (h: Harness, url: string, extra: { text?: string } = {}): string =>
  h.fx.capture.capture({ idempotencyKey: nextKey(), channel: 'quick', url, ...(extra.text === undefined ? {} : { text: extra.text }) }, caller).result.itemId;
const run = (h: Harness, itemId: string, attempt = 1, manual = false) => h.service.run(manual ? { itemId, manual: true } : { itemId }, attempt);
interface ArtifactRow { id: string; state: string; error: string | null; source_sha256: string; output_sha256: string | null; output_size: number | null; processor: string; processor_version: string; kind: string; params_hash: string }
const artifacts = (h: Harness, itemId: string): ArtifactRow[] => h.fx.rows<ArtifactRow>('SELECT * FROM derived_artifacts WHERE item_id = ? ORDER BY created_at, id', itemId);
const passagesOf = (h: Harness, itemId: string): Array<{ ordinal: number; block_id: string; kind: string; text: string }> =>
  h.fx.rows('SELECT ordinal, block_id, kind, text FROM doc_blocks WHERE item_id = ? AND ordinal >= ? ORDER BY ordinal', itemId, DERIVED_ORDINAL_BASE);
const found = (h: Harness, q: string, extra: { type?: 'note' | 'file' | 'bookmark' } = {}): string[] => h.fx.search.search({ q, ...extra }).results.map((r) => r.item.id);
const audits = (h: Harness, name: string): Array<Record<string, unknown>> => h.fx.outbox().filter((row) => row.event === `savesphere.${name}`).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);
const readBlob = async (h: Harness, hash: string): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of await h.fx.blobs.open(hash)) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
};

describe('queueing from the metadata job', () => {
  it('queues one readable-text job after a page was read, keyed by the item (manual refetches at a higher priority)', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post');
    h.routes.set('https://example.com/post', { body: pageOf('harbour') });
    await h.links.run({ itemId: id }, 1);
    expect(h.queued.filter((q) => q.kind === READABLE_TEXT_KIND)).toEqual([readableTextJob(id, false)]);
    expect(readableTextJob(id, false)).toEqual({ kind: READABLE_TEXT_KIND, payload: { itemId: id }, idempotencyKey: `${READABLE_TEXT_KIND}:${id}`, priority: 0, maxAttempts: READABLE_TEXT_MAX_ATTEMPTS });
    expect(readableTextJob(id, true)).toMatchObject({ payload: { itemId: id, manual: true }, priority: 1 });
  });

  it('queues nothing for a page that was not read, and nothing for video and social hosts (metadata only)', async () => {
    const h = start();
    const blocked = save(h, 'https://example.com/blocked');
    h.routes.set('https://example.com/blocked', { blocked: 'address', host: 'example.com', hop: 0 });
    await h.links.run({ itemId: blocked }, 1);
    const video = save(h, 'https://www.youtube.com/watch?v=abc');
    h.routes.set('https://www.youtube.com/watch?v=abc', { body: pageOf('video') });
    await h.links.run({ itemId: video }, 1);
    expect(h.queued.filter((q) => q.kind === READABLE_TEXT_KIND)).toEqual([]);
    expect(isMetadataOnlyHost('www.youtube.com')).toBe(true);
    expect(isMetadataOnlyHost('m.youtu.be')).toBe(true);
    expect(isMetadataOnlyHost('notyoutube.com')).toBe(false);
    expect(isMetadataOnlyHost('example.com')).toBe(false);
  });

  it('with automatic link fetching off, no metadata job runs, so no snapshot job is queued', () => {
    const h = start();
    h.links.updateSettings({ metadata: false }, OWNER);
    const id = save(h, 'https://example.com/off');
    expect(h.queued).toEqual([]);
    expect(h.fx.rows('SELECT fetch_state FROM bookmarks WHERE item_id = ?', id)).toEqual([{ fetch_state: 'skipped' }]);
  });
});

describe('the snapshot', () => {
  it('stores a derived artifact, its Markdown blob and passages, and the bookmark becomes searchable by its page text', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post');
    h.routes.set('https://example.com/post', { body: pageOf('lighthouse', '<h2>Keepers</h2><p>The <a href="/keepers">keepers</a> climbed.</p>') });
    expect(found(h, 'lighthouse')).toEqual([]);
    const result = await run(h, id);
    expect(result).toMatchObject({ summary: 'Saved the readable text of the page.', data: { state: 'done', truncated: false } });

    const rows = artifacts(h, id);
    expect(rows).toHaveLength(1);
    const body = pageOf('lighthouse', '<h2>Keepers</h2><p>The <a href="/keepers">keepers</a> climbed.</p>');
    expect(rows[0]).toMatchObject({
      state: 'ok', error: null, kind: 'readable-text', processor: READABLE_PROCESSOR, processor_version: READABLE_PROCESSOR_VERSION, source_sha256: sha(body),
    });
    expect(rows[0]!.params_hash).toMatch(/^[0-9a-f]{16}$/);
    const markdown = await readBlob(h, rows[0]!.output_sha256!);
    expect(markdown.startsWith('---\nsource: "https://example.com/post"\nsnapshotAt: "')).toBe(true);
    expect(markdown).toContain('title: "About the lighthouse"');
    expect(markdown).toContain('## Keepers');
    expect(markdown).toContain('[keepers](https://example.com/keepers)');
    expect(rows[0]!.output_size).toBe(Buffer.byteLength(markdown));
    expect(markdown).not.toMatch(/<(?!\/?b>)/); // no raw HTML in the stored file

    // the blob is referenced by the artifact, with the artifact's id as owner
    expect(h.fx.rows('SELECT owner_kind, owner_id FROM blob_refs WHERE blob_sha256 = ?', rows[0]!.output_sha256!)).toEqual([{ owner_kind: 'derived-artifact', owner_id: rows[0]!.id }]);
    // passages in the full-text index: found by a word that is only in the page
    const passages = passagesOf(h, id);
    expect(passages.length).toBeGreaterThan(0);
    expect(passages.every((p) => p.kind === SNAPSHOT_PASSAGE_KIND && p.block_id === rows[0]!.id && p.ordinal >= DERIVED_ORDINAL_BASE)).toBe(true);
    expect(passages.map((p) => p.text).join(' ')).not.toMatch(/https?:|\*\*|\]\(/); // Markdown syntax and URLs are not indexed
    expect(found(h, 'lighthouse')).toEqual([id]);
    expect(found(h, 'keepers climbed')).toEqual([id]);
    expect(found(h, 'lighthouse', { type: 'bookmark' })).toEqual([id]);
    expect(found(h, 'lighthouse', { type: 'note' })).toEqual([]);
    h.fx.search.checkIndex();
  });

  it('is idempotent: a second run on the same page changes nothing (one artifact, one extraction)', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post');
    h.routes.set('https://example.com/post', { body: pageOf('harbour') });
    await run(h, id);
    const before = artifacts(h, id);
    const again = await run(h, id);
    expect(again.data).toMatchObject({ state: 'unchanged', artifact: before[0]!.id });
    expect(artifacts(h, id)).toEqual(before);
    expect(h.extracted).toHaveLength(1);
    expect(h.fx.count('blob_refs', "owner_kind = 'derived-artifact'")).toBe(1);
    expect(passagesOf(h, id).length).toBe(passagesOf(h, id).filter((p) => p.block_id === before[0]!.id).length);
  });

  it('replaces the artifact when the page changed: one row, the old passages and blob reference gone, the new text found', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post');
    h.routes.set('https://example.com/post', { body: pageOf('harbour') });
    await run(h, id);
    const first = artifacts(h, id)[0]!;
    h.fx.advance();
    h.routes.set('https://example.com/post', { body: pageOf('glacier') });
    const second = await run(h, id);
    expect(second.data).toMatchObject({ state: 'done' });
    const rows = artifacts(h, id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).not.toBe(first.id);
    expect(rows[0]!.source_sha256).not.toBe(first.source_sha256);
    expect(h.fx.rows('SELECT owner_id FROM blob_refs WHERE owner_kind = ? ORDER BY owner_id', 'derived-artifact')).toEqual([{ owner_id: rows[0]!.id }]);
    expect(passagesOf(h, id).every((p) => p.block_id === rows[0]!.id)).toBe(true);
    expect(found(h, 'harbour')).toEqual([]);
    expect(found(h, 'glacier')).toEqual([id]);
    h.fx.search.checkIndex();
  });

  it('keeps the bookmark\'s own notes searchable beside the snapshot, through a re-materialisation of the note', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post', { text: 'my private remark about periscopes' });
    expect(found(h, 'periscopes')).toEqual([id]);
    h.routes.set('https://example.com/post', { body: pageOf('lighthouse') });
    await run(h, id);
    expect(found(h, 'periscopes')).toEqual([id]);
    expect(found(h, 'lighthouse')).toEqual([id]);
    const snapshotBefore = passagesOf(h, id);
    h.fx.docs.materializer.run(id); // the materializer deletes and rewrites the note's passages when it changed; the derived ones are not its to touch
    h.fx.db.prepare("DELETE FROM doc_blocks WHERE item_id = ? AND ordinal < ?").run(id, DERIVED_ORDINAL_BASE); // force a rewrite
    h.fx.docs.materializer.run(id);
    expect(passagesOf(h, id)).toEqual(snapshotBefore);
    expect(found(h, 'periscopes')).toEqual([id]);
    expect(found(h, 'lighthouse')).toEqual([id]);
    h.fx.search.checkIndex();
  });

  it('survives the cascade of a purge: the passages leave the index with the item', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post');
    h.routes.set('https://example.com/post', { body: pageOf('lighthouse') });
    await run(h, id);
    h.fx.db.prepare('DELETE FROM items WHERE id = ?').run(id);
    expect(h.fx.count('derived_artifacts')).toBe(0);
    expect(h.fx.count('doc_blocks')).toBe(0);
    expect(found(h, 'lighthouse')).toEqual([]);
    h.fx.search.checkIndex();
  });

  it('cuts a snapshot over 2 MiB at a block boundary with a visible marker (PD-204), and says so', () => {
    const block = `${'word '.repeat(50).trim()}\n\n`;
    const [clipped, cut] = clipSnapshot(block.repeat(100), 1000);
    expect(cut).toBe(true);
    expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(1000 + SNAPSHOT_TRUNCATION_MARKER.length + 10);
    expect(clipped.endsWith(`${SNAPSHOT_TRUNCATION_MARKER}\n`)).toBe(true);
    expect(clipped).toContain('word word');
    expect(clipSnapshot('short text', 1000)).toEqual(['short text', false]);
    const multibyte = clipSnapshot('é'.repeat(3000), 1000);
    expect(multibyte[1]).toBe(true);
  });

  it('cuts a real page whose text is over 2 MiB: marker in the text, truncated in the front matter and the job result, passages capped', async () => {
    const huge = Buffer.from(`<!doctype html><html><head><title>Big</title></head><body><article>${`<p>${'lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(60)}</p>`.repeat(700)}</article></body></html>`);
    expect(huge.length).toBeLessThan(5 * 1024 * 1024);
    const h = start();
    const id = save(h, 'https://example.com/big');
    h.routes.set('https://example.com/big', { body: huge });
    const result = await run(h, id);
    expect(result.data).toMatchObject({ state: 'done', truncated: true });
    const row = artifacts(h, id)[0]!;
    expect(row).toMatchObject({ state: 'ok' });
    expect(row.output_size!).toBeLessThan(2 * 1024 * 1024 + 4096);
    const markdown = await readBlob(h, row.output_sha256!);
    expect(markdown).toContain('\ntruncated: true\n---\n');
    expect(markdown.trimEnd().endsWith(SNAPSHOT_TRUNCATION_MARKER)).toBe(true);
    expect(found(h, 'lorem')).toEqual([id]);
  });
});

describe('what is not read', () => {
  it('records a page that is not an article as a failed artifact and does not retry it, except on a manual refetch', async () => {
    const h = start();
    const id = save(h, 'https://example.com/login');
    h.routes.set('https://example.com/login', { body: Buffer.from('<!doctype html><html><body><p>Please sign in.</p></body></html>') });
    expect(await run(h, id)).toMatchObject({ data: { state: 'failed', code: 'no-article' } });
    expect(artifacts(h, id)).toMatchObject([{ state: 'failed', error: 'no-article', output_sha256: null, output_size: null }]);
    expect(h.fx.count('doc_blocks')).toBe(0);
    expect(await run(h, id)).toMatchObject({ data: { state: 'unchanged' } });
    expect(h.extracted).toHaveLength(1);
    // a manual refetch tries again (and fails again without duplicating the row)
    expect(await run(h, id, 1, true)).toMatchObject({ data: { state: 'failed' } });
    expect(h.extracted).toHaveLength(2);
    expect(artifacts(h, id)).toHaveLength(1);
    // a page that changed is a new source: it is read, and its snapshot replaces the failed row
    h.routes.set('https://example.com/login', { body: pageOf('lighthouse') });
    expect(await run(h, id)).toMatchObject({ data: { state: 'done' } });
    expect(artifacts(h, id)).toMatchObject([{ state: 'ok' }]);
  });

  it('keeps the old snapshot when a changed page cannot be read (link rot protection)', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post');
    h.routes.set('https://example.com/post', { body: pageOf('lighthouse') });
    await run(h, id);
    h.routes.set('https://example.com/post', { body: Buffer.from('<!doctype html><html><body><p>Gone.</p></body></html>') });
    await run(h, id);
    expect(artifacts(h, id).map((a) => a.state).sort()).toEqual(['failed', 'ok']);
    expect(found(h, 'lighthouse')).toEqual([id]);
  });

  it('records the closed reason when the extractor gives up (too complex, timeout, out of memory) and never retries it', async () => {
    for (const reason of ['too-complex', 'timeout', 'out-of-memory'] as const) {
      const h = start({ extract: async () => ({ ok: false, reason, retryable: false }) });
      const id = save(h, `https://example.com/${reason}`);
      h.routes.set(`https://example.com/${reason}`, { body: pageOf('x') });
      expect(await run(h, id)).toMatchObject({ data: { state: 'failed', code: reason } });
      expect(artifacts(h, id)).toMatchObject([{ state: 'failed', error: reason }]);
    }
  });

  it('retries a crashed extractor until the last attempt, then records the failure', async () => {
    const h = start({ extract: async () => ({ ok: false, reason: 'crashed', retryable: true }) });
    const id = save(h, 'https://example.com/post');
    h.routes.set('https://example.com/post', { body: pageOf('x') });
    await expect(run(h, id, 1)).rejects.toThrow(/will be retried/);
    await expect(run(h, id, 2)).rejects.toThrow(/will be retried/);
    expect(artifacts(h, id)).toEqual([]);
    expect(await run(h, id, READABLE_TEXT_MAX_ATTEMPTS)).toMatchObject({ data: { state: 'failed', code: 'crashed' } });
    expect(artifacts(h, id)).toMatchObject([{ state: 'failed', error: 'crashed' }]);
  });

  it('retries a transient fetch failure, then ends quietly with nothing recorded', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post'); // no route: the fake fetcher answers dns
    await expect(run(h, id, 1)).rejects.toThrow(/will be retried/);
    expect(await run(h, id, READABLE_TEXT_MAX_ATTEMPTS)).toMatchObject({ data: { state: 'failed', code: 'dns' } });
    h.routes.set('https://example.com/post', { status: 503 });
    await expect(run(h, id, 1)).rejects.toThrow(/will be retried/);
    h.routes.set('https://example.com/post', { status: 404 });
    expect(await run(h, id, 1)).toMatchObject({ data: { state: 'failed', code: 'http-4xx' } });
    expect(artifacts(h, id)).toEqual([]);
    expect(h.extracted).toEqual([]);
  });

  it('audits a guard refusal (reason, hop and host name, never the URL) and does not retry it', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post');
    h.routes.set('https://example.com/post', { blocked: 'address', host: 'example.com', hop: 1 });
    expect(await run(h, id)).toMatchObject({ data: { state: 'failed', code: 'blocked' } });
    expect(audits(h, 'fetch-blocked')).toEqual([{ itemId: id, reason: 'address', hop: 1, host: 'example.com' }]);
    expect(JSON.stringify(h.fx.outbox())).not.toContain('/post');
  });

  it('skips a page that is not HTML, a missing, trashed or non-bookmark item, and a Hub with no extractor', async () => {
    const h = start();
    const pdf = save(h, 'https://example.com/doc.pdf');
    h.routes.set('https://example.com/doc.pdf', { contentType: 'application/pdf', body: Buffer.from('%PDF-1.7') });
    expect(await run(h, pdf)).toMatchObject({ data: { state: 'skipped', code: 'not-html' } });
    expect(await run(h, 'no-such-item')).toMatchObject({ data: { state: 'gone' } });
    const note = h.fx.capture.capture({ idempotencyKey: nextKey(), channel: 'quick', text: 'just a note' }, caller).result.itemId;
    expect(await run(h, note)).toMatchObject({ data: { state: 'gone' } });
    const trashed = save(h, 'https://example.com/trashed');
    h.fx.items.trash(trashed, OWNER);
    expect(await run(h, trashed)).toMatchObject({ data: { state: 'gone' } });
    const bare = start({ extract: 'none' });
    const id = save(bare, 'https://example.com/post');
    expect(await run(bare, id)).toMatchObject({ data: { state: 'skipped', code: 'unavailable' } });
    expect(bare.asked).toEqual([]);
    await expect(h.service.run('nope', 1)).rejects.toThrow(/payload/);
    await expect(h.service.run({}, 1)).rejects.toThrow(/itemId/);
  });

  it('video and social pages are metadata only even on a manual refetch', async () => {
    const h = start();
    const id = save(h, 'https://www.tiktok.com/@a/video/1');
    expect(await run(h, id, 1, true)).toMatchObject({ data: { state: 'skipped', code: 'metadata-only' } });
    expect(h.asked).toEqual([]);
  });
});

describe('the owner switch', () => {
  it('with automatic link fetching off, an automatic run does nothing (no fetch) and a manual refetch still runs', async () => {
    const h = start();
    const id = save(h, 'https://example.com/post');
    h.routes.set('https://example.com/post', { body: pageOf('lighthouse') });
    h.links.updateSettings({ metadata: false }, OWNER);
    expect(await run(h, id)).toMatchObject({ data: { state: 'skipped', code: 'disabled' } });
    expect(h.asked).toEqual([]);
    expect(artifacts(h, id)).toEqual([]);
    expect(await run(h, id, 1, true)).toMatchObject({ data: { state: 'done' } });
    expect(found(h, 'lighthouse')).toEqual([id]);
  });
});

describe('derived passages', () => {
  it('splits Markdown into passages, drops syntax, links and front matter, and caps the total', () => {
    const md = '---\ntitle: "x"\n---\n\n# Heading\n\nA paragraph with **bold**, a [link](https://example.com/secret-path) and [image: cat](https://cdn.example/cat.png).\n\n- item one\n- item two\n\n```\ncode line\n```\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n';
    const passages = markdownToPassages(md);
    const text = passages.join(' ');
    expect(text).toContain('Heading');
    expect(text).toContain('A paragraph with bold, a link and cat.');
    expect(text).toContain('item one');
    expect(text).toContain('code line');
    expect(text).not.toMatch(/secret-path|cdn\.example|---|\*\*|title:/);
    expect(markdownToPassages('')).toEqual([]);
    const long = markdownToPassages(`${'sentence number one is here. '.repeat(500)}`, 200);
    expect(long.length).toBeGreaterThan(10);
    expect(long.every((p) => p.length <= 200)).toBe(true);
    expect(markdownToPassages('word '.repeat(10_000), 200, 1000).join('').length).toBeLessThanOrEqual(1200);
  });
});
