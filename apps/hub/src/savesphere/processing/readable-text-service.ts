import { createHash } from 'node:crypto';
import type { SaveSphereLinkFetchSettings } from '@dude-devtools/contracts/hub';
import { hostOfUrl } from '@dude-devtools/savesphere';
import type { BlobStore } from '../../blobs/blob-store.js';
import { addBlobRef, recordBlob, removeBlobRef } from '../../blobs/registry.js';
import { SafeFetchError, safeFetch } from '../../net/safe-fetch/index.js';
import type { BlockReason, ResolveAll, SafeFetch } from '../../net/safe-fetch/index.js';
import { PermanentJobError } from '../../queue/job-error.js';
import type { JobResult } from '../../queue/job-kinds.js';
import type { EnqueueInput } from '../../queue/job-queue.js';
import { commit, iso } from '../context.js';
import type { SaveSphereContext } from '../context.js';
import { GUARD_REASONS, auditFetchBlocked } from '../capture/fetch-audit.js';
import { decodeHtml, isHtmlContentType } from '../capture/link-metadata.js';
import { deleteDerivedPassages, markdownToPassages, replaceDerivedPassages } from './derived-passages.js';
import type { ReadableExtractor, ReadableFailureReason } from './extraction-runner.js';
import type { ReadableArticle } from './readable-extract.js';

/**
 * The readable-text snapshot of a bookmark (32-SS3, Milestone 896 part B, PD-190, PD-198, PD-199, PD-204): the job `capture.readable-text`. The metadata job (`link-fetch-service.ts`) queues it after
 * a page was read; this job REFETCHES the page through the SSRF-safe fetcher (the plan keeps no full-page HTML anywhere, so there is nothing stored to reuse and the page's bytes never pass through
 * the queue's payload), hashes the body, and unless it already holds an artifact for that exact content, hands the HTML to the child-process extractor (`extraction-runner.ts`: pre-scan,
 * `linkedom`, Readability, the allowlist converter, a 256 MB heap limit and a wall-clock kill, concurrency 1). The result is stored as a DERIVED ARTIFACT:
 *
 * - a `derived_artifacts` row, processor `readable-text`, version `1`, `source_sha256` the SHA-256 of the fetched bytes, `params_hash` the hash of the limits that shaped the output;
 * - the Markdown (a small front-matter block of plain strings, then the text) as a blob, owner kind `derived-artifact`, owner id the artifact's id; and
 * - its passages in the full-text index (`derived-passages.ts`), so the bookmark is found by the text of its page and the text survives link rot.
 *
 * An item holds at most ONE successful readable-text artifact (a new one replaces the old: its row, its passages and its blob reference go in the same transaction) and at most one failed row
 * (the latest page that could not be read, so it is not retried until the page or the processor version changes). A manual refetch retries a failed one.
 *
 * PD-204: a snapshot is a derived artifact, never a note, so the Yjs state ceiling does not apply; the 2 MiB source rule applies as a cut: Markdown over 2 MiB is truncated at a block boundary with a
 * visible marker (the artifact stays `ok`; the front matter says `truncated: true`). Fewer than 120 readable characters is not an article (`no-article`, recorded as a failed artifact).
 *
 * Outcomes are neutral and closed (the job result and `derived_artifacts.error` carry a code, never a message, a URL or page text). Guard refusals audit `savesphere.fetch-blocked` (reason, hop,
 * host name). Transient failures (DNS, timeout, network, 429, 5xx, a crashed child) retry with the queue's backoff and are recorded as failed on the last attempt. Automatic runs obey the owner's
 * `capture.link-fetch` switch; a manual refetch always runs. Video and social hosts get metadata only.
 */
export const READABLE_TEXT_KIND = 'capture.readable-text';
export const READABLE_TEXT_MAX_ATTEMPTS = 3;
/** One attempt: the fetch (10 s), the extraction (30 s wall clock) and the database work, with room. */
export const READABLE_TEXT_TIMEOUT_MS = 120_000;
export const READABLE_PROCESSOR = 'readable-text';
export const READABLE_PROCESSOR_VERSION = '1';
export const READABLE_ARTIFACT_KIND = 'readable-text';
/** PD-204's source ceiling for text built from a capture. */
export const SNAPSHOT_MARKDOWN_MAX_BYTES = 2 * 1024 * 1024;
export const SNAPSHOT_TRUNCATION_MARKER = '*[The snapshot was cut here: the page text is longer than 2 MiB.]*';
const BLOB_MAX_BYTES = SNAPSHOT_MARKDOWN_MAX_BYTES + 64 * 1024;
const HTML_DECODE_LIMIT = 6 * 1024 * 1024;

/** Video and social pages get metadata only (PD-190): their HTML is a player or a login wall, not an article. */
export const METADATA_ONLY_HOSTS: readonly string[] = [
  'youtube.com', 'youtu.be', 'vimeo.com', 'dailymotion.com', 'twitch.tv', 'tiktok.com', 'instagram.com', 'facebook.com', 'fb.watch', 'twitter.com', 'x.com', 'threads.net', 'pinterest.com',
];

export function isMetadataOnlyHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/\.$/, '');
  return METADATA_ONLY_HOSTS.some((blocked) => lower === blocked || lower.endsWith(`.${blocked}`));
}

/** The queue entry for a bookmark's snapshot: one queued or running job per item. */
export function readableTextJob(itemId: string, manual: boolean): EnqueueInput {
  return { kind: READABLE_TEXT_KIND, payload: manual ? { itemId, manual: true } : { itemId }, idempotencyKey: `${READABLE_TEXT_KIND}:${itemId}`, priority: manual ? 1 : 0, maxAttempts: READABLE_TEXT_MAX_ATTEMPTS };
}

export interface ReadableTextDeps {
  blobs: Pick<BlobStore, 'put'>;
  /** The child-process extractor. Without it the job reports that snapshots are not set up. */
  extract?: ReadableExtractor;
  /** The owner's link-fetch switch (`LinkFetchService.getSettings`); without it automatic runs are allowed. */
  settings?: () => SaveSphereLinkFetchSettings;
  /** Replaces the production fetcher (specs). */
  fetch?: SafeFetch;
  /** Replaces the system resolver of every fetch (specs). */
  resolveAll?: ResolveAll;
}

export interface ReadableTextService {
  /** One run of the `capture.readable-text` job. `attempt` is 1-based. */
  run(payload: unknown, attempt: number, signal?: AbortSignal): Promise<JobResult>;
}

interface BookmarkRow {
  url: string;
  final_url: string | null;
  trashed_at: string | null;
}

interface ArtifactRow {
  id: string;
  state: 'ok' | 'failed';
  output_sha256: string | null;
}

const sha256Hex = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const TRANSIENT_REASONS: ReadonlySet<BlockReason> = new Set(['dns', 'timeout', 'network']);

/** The Markdown file of a snapshot: a front-matter block of JSON-quoted strings (valid YAML, no raw `<`), then the text. */
function snapshotFile(article: ReadableArticle, source: string, at: string, truncated: boolean, body: string): string {
  const quoted = (value: string): string => JSON.stringify(value).replace(/</g, '\\u003c');
  const lines = ['---', `source: ${quoted(source)}`, `snapshotAt: ${quoted(at)}`];
  for (const [key, value] of [['title', article.title], ['byline', article.byline], ['site', article.siteName], ['lang', article.lang], ['excerpt', article.excerpt]] as const) {
    if (value !== null) lines.push(`${key}: ${quoted(value)}`);
  }
  if (truncated) lines.push('truncated: true');
  lines.push('---', '');
  return `${lines.join('\n')}${body}`;
}

/** Cuts the Markdown to the ceiling at a block boundary and appends the marker; the second value says whether it was cut. */
export function clipSnapshot(markdown: string, maxBytes = SNAPSHOT_MARKDOWN_MAX_BYTES): [string, boolean] {
  if (Buffer.byteLength(markdown, 'utf8') <= maxBytes) return [markdown, false];
  let cut = markdown.slice(0, maxBytes);
  while (Buffer.byteLength(cut, 'utf8') > maxBytes) cut = cut.slice(0, Math.floor(cut.length * 0.9));
  const boundary = cut.lastIndexOf('\n\n');
  if (boundary > cut.length / 2) cut = cut.slice(0, boundary);
  return [`${cut.trimEnd()}\n\n${SNAPSHOT_TRUNCATION_MARKER}\n`, true];
}

export function createReadableTextService(ctx: SaveSphereContext, deps: ReadableTextDeps): ReadableTextService {
  const { db } = ctx;
  const fetcher = deps.fetch ?? safeFetch;
  const paramsHash = sha256Hex(JSON.stringify({ markdownMaxBytes: SNAPSHOT_MARKDOWN_MAX_BYTES, converter: 1 })).slice(0, 16);

  const artifactOf = (itemId: string, source: string): ArtifactRow | undefined =>
    db.prepare('SELECT id, state, output_sha256 FROM derived_artifacts WHERE item_id = ? AND source_sha256 = ? AND processor = ? AND processor_version = ?')
      .get(itemId, source, READABLE_PROCESSOR, READABLE_PROCESSOR_VERSION) as ArtifactRow | undefined;

  /** Removes artifact rows of this processor from an item (their passages and blob references with them). `keepOk` leaves the successful one. */
  function dropArtifacts(itemId: string, at: number, keepOk: boolean): void {
    const rows = db.prepare('SELECT id, state, output_sha256 FROM derived_artifacts WHERE item_id = ? AND processor = ?').all(itemId, READABLE_PROCESSOR) as unknown as ArtifactRow[];
    for (const row of rows) {
      if (keepOk && row.state === 'ok') continue;
      deleteDerivedPassages(db, itemId, row.id);
      if (row.output_sha256 !== null) removeBlobRef(db, { sha256: row.output_sha256, ownerKind: 'derived-artifact', ownerId: row.id, now: at });
      db.prepare('DELETE FROM derived_artifacts WHERE id = ?').run(row.id);
    }
  }

  function recordFailure(itemId: string, source: string, code: ReadableFailureReason | 'fetch'): void {
    commit(ctx, () => {
      if (db.prepare('SELECT 1 AS x FROM items WHERE id = ?').get(itemId) === undefined) return;
      const at = ctx.now();
      dropArtifacts(itemId, at, true);
      db.prepare(
        `INSERT INTO derived_artifacts(id, item_id, kind, source_sha256, processor, processor_version, params_hash, state, error, output_sha256, output_size, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, 'failed', ?, NULL, NULL, ?)`,
      ).run(ctx.newId(), itemId, READABLE_ARTIFACT_KIND, source, READABLE_PROCESSOR, READABLE_PROCESSOR_VERSION, paramsHash, code, iso(at));
    });
  }

  const result = (state: 'done' | 'unchanged' | 'failed' | 'skipped' | 'gone', summary: string, data: Record<string, unknown> = {}): JobResult => ({ summary, data: { state, ...data } });

  /** A transient failure is retried by the queue until the last attempt, then it ends the job quietly (nothing about the page was learned, so nothing is recorded). */
  function transient(code: string, attempt: number): JobResult {
    if (attempt >= READABLE_TEXT_MAX_ATTEMPTS) return result('failed', `The page text was not saved (${code}).`, { code });
    throw new Error(`The page could not be read (${code}); it will be retried.`);
  }

  async function run(payload: unknown, attempt: number, signal?: AbortSignal): Promise<JobResult> {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new PermanentJobError('The job payload must be an object.');
    const { itemId, manual } = payload as { itemId?: unknown; manual?: unknown };
    if (typeof itemId !== 'string' || itemId.length === 0 || itemId.length > 64) throw new PermanentJobError('The job payload "itemId" must be an item id.');
    if (deps.extract === undefined) return result('skipped', 'Page text snapshots are not set up on this Hub.', { code: 'unavailable' });
    const row = db.prepare('SELECT b.url AS url, b.final_url AS final_url, i.trashed_at AS trashed_at FROM bookmarks b JOIN items i ON i.id = b.item_id WHERE b.item_id = ?').get(itemId) as BookmarkRow | undefined;
    if (row === undefined || row.trashed_at !== null) return result('gone', 'The bookmark is gone; nothing to read.');
    if (manual !== true && deps.settings !== undefined && !deps.settings().metadata) return result('skipped', 'Automatic link fetching is off.', { code: 'disabled' });
    const pageUrl = row.final_url ?? row.url;
    const host = hostOfUrl(pageUrl);
    if (host !== null && isMetadataOnlyHost(host)) return result('skipped', 'Video and social pages keep their metadata only.', { code: 'metadata-only' });

    let page;
    try {
      page = await fetcher(pageUrl, {
        kind: 'html', accept: isHtmlContentType, onBlocked: (event) => auditFetchBlocked(ctx, itemId, event),
        ...(deps.resolveAll === undefined ? {} : { resolveAll: deps.resolveAll }),
      });
    } catch (error) {
      if (error instanceof SafeFetchError) {
        if (GUARD_REASONS.has(error.reason)) return result('failed', 'The page text was not saved (blocked).', { code: 'blocked' });
        if (error.reason === 'content-type') return result('skipped', 'The page is not an HTML page.', { code: 'not-html' });
        if (error.reason === 'too-large') return result('failed', 'The page text was not saved (too-large).', { code: 'too-large' });
        if (error.reason === 'content-encoding') return result('failed', 'The page text was not saved (compressed).', { code: 'compressed' });
        if (TRANSIENT_REASONS.has(error.reason)) return transient(error.reason, attempt);
      }
      return transient('network', attempt);
    }
    if (page.status === 429) return transient('rate-limited', attempt);
    if (page.status >= 500) return transient('http-5xx', attempt);
    if (page.status < 200 || page.status >= 300) return result('failed', 'The page text was not saved (http-4xx).', { code: 'http-4xx' });
    if (signal?.aborted === true) throw new Error('The job was interrupted; it will be retried.');

    const source = sha256Hex(page.body);
    const existing = artifactOf(itemId, source);
    if (existing !== undefined && (existing.state === 'ok' || manual !== true)) return result('unchanged', 'The page text is already saved for this version of the page.', { artifact: existing.id });

    const extraction = await deps.extract({ html: decodeHtml(page.body, page.contentType, HTML_DECODE_LIMIT), url: page.finalUrl, ...(signal === undefined ? {} : { signal }) });
    if (!extraction.ok) {
      if (extraction.retryable && attempt < READABLE_TEXT_MAX_ATTEMPTS) throw new Error(`The page could not be processed (${extraction.reason}); it will be retried.`);
      recordFailure(itemId, source, extraction.reason);
      return result('failed', `The page text was not saved (${extraction.reason}).`, { code: extraction.reason });
    }

    const { article } = extraction;
    const [body, truncated] = clipSnapshot(article.markdown);
    const at = ctx.now();
    const file = Buffer.from(snapshotFile(article, page.finalUrl, iso(at), truncated, body), 'utf8');
    const stored = await deps.blobs.put(file, { maxBytes: BLOB_MAX_BYTES });
    const passages = markdownToPassages(body);
    const artifactId = ctx.newId();
    const written = commit(ctx, (): boolean => {
      const item = db.prepare('SELECT trashed_at FROM items WHERE id = ?').get(itemId) as { trashed_at: string | null } | undefined;
      if (item === undefined) return false; // purged while the page was read: the stored blob is collected by the ordinary garbage collector
      const now = ctx.now();
      dropArtifacts(itemId, now, false);
      recordBlob(db, { sha256: stored.sha256, size: stored.size, now, created: stored.created });
      db.prepare(
        `INSERT INTO derived_artifacts(id, item_id, kind, source_sha256, processor, processor_version, params_hash, state, error, output_sha256, output_size, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, 'ok', NULL, ?, ?, ?)`,
      ).run(artifactId, itemId, READABLE_ARTIFACT_KIND, source, READABLE_PROCESSOR, READABLE_PROCESSOR_VERSION, paramsHash, stored.sha256, stored.size, iso(now));
      addBlobRef(db, { sha256: stored.sha256, ownerKind: 'derived-artifact', ownerId: artifactId, now });
      replaceDerivedPassages(db, itemId, artifactId, passages);
      return true;
    });
    if (!written) return result('gone', 'The bookmark was removed while its page was read.');
    return result('done', 'Saved the readable text of the page.', { artifact: artifactId, passages: passages.length, truncated, size: stored.size });
  }

  return { run };
}
