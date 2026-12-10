import { SAVESPHERE_LINK_FETCH_KEY } from '@dude-devtools/contracts/hub';
import type { SaveSphereBookmark, SaveSphereBookmarkFetchState, SaveSphereLinkFetchSettings } from '@dude-devtools/contracts/hub';
import { TITLE_MAX_LENGTH, hostOfUrl, isShortLinkHost } from '@dude-devtools/savesphere';
import type { BlobStore } from '../../blobs/blob-store.js';
import { addBlobRef, recordBlob, removeBlobRef } from '../../blobs/registry.js';
import { SafeFetchError, safeFetch } from '../../net/safe-fetch/index.js';
import type { BlockReason, BlockedEvent, FetchKind, ResolveAll, SafeFetch } from '../../net/safe-fetch/index.js';
import { PermanentJobError } from '../../queue/job-error.js';
import type { JobResult } from '../../queue/job-kinds.js';
import type { EnqueueInput } from '../../queue/job-queue.js';
import { SYSTEM_ACTOR, SaveSphereError, auditEvent, commit, iso } from '../context.js';
import type { SaveSphereActor, SaveSphereContext } from '../context.js';
import { feedBookmark } from './bookmark-rows.js';
import type { ItemsService } from '../items-service.js';
import { isMetadataOnlyHost, readableTextJob } from '../processing/readable-text-service.js';
import { clipText } from './capture-body.js';
import { GUARD_REASONS, auditFetchBlocked } from './fetch-audit.js';
import type { CaptureService } from './capture-service.js';
import { decodeHtml, isHtmlContentType, parseLinkMetadata, sniffImage } from './link-metadata.js';
import type { LinkMetadata } from './link-metadata.js';

/**
 * Link metadata for bookmarks (32-SS3, Milestone 896 part A, PD-185, PD-190, PD-199). A bookmark is created `pending` by the capture service; this service queues the
 * `capture.fetch-metadata` job for it, and the job (below) fetches the page through the SSRF-safe fetcher (`net/safe-fetch`), reads the head with the small tolerant parser
 * (`link-metadata.ts`; the DOM, Readability and the readable-text snapshot are the separate `capture.readable-text` job), fetches the icon and the preview image through the same
 * fetcher, stores them as blobs (owner kind `bookmark`, owner id the item id) and records the result.
 *
 * What the job decides, as the bookmark's `fetch_state` and a closed `fetch_error` code (never a message, a URL or an address):
 * - `done`: the page was read. A page with no head, or an icon or image that could not be had, is still done (those are best-effort).
 * - `blocked`: the SSRF guard refused a hop (`scheme`, `port`, `userinfo`, `host-name`, `address`, `bad-url`, `bad-redirect`, `too-many-redirects`). No retry. Audited as `savesphere.fetch-blocked` with
 *   the closed reason, the hop and the host NAME (a literal IP is only counted as `literal`), never the URL.
 * - `skipped`: the page is not HTML (`not-html`: a PDF or an image link has no head to read), or automatic fetching is off (`disabled`).
 * - `failed`: the page is too large (`too-large`), compressed (`compressed`), answered 4xx (`http-4xx`), kept answering 5xx or 429 (`http-5xx`, `rate-limited`), did not resolve, answered in
 *   time or at all (`dns`, `timeout`, `network`). The last three and the 5xx family are RETRIED (3 attempts, the queue's exponential backoff) before they are recorded as failed; the others end at once.
 *
 * Short links (PD-185): a bookmark on a known short-link host (`SHORT_LINK_HOSTS`) is resolved by the page fetch itself (the fetcher follows the redirects, each hop re-checked). The final
 * URL is then handed to `CaptureService.resolveFinalUrl`, which folds the new item into an existing bookmark of that URL ("seen again") or re-keys the bookmark on it.
 *
 * The item's title is replaced by the page title only when it is still the placeholder the capture gave it (the host name), so an owner's own title is never overwritten.
 * Settings: `capture.link-fetch` `{ metadata }` (default on) switches AUTOMATIC fetching; a manual refetch always runs.
 */
export const FETCH_METADATA_KIND = 'capture.fetch-metadata';
export const FETCH_METADATA_MAX_ATTEMPTS = 3;
export const FETCH_METADATA_TIMEOUT_MS = 90_000;
/** Pending bookmarks one sweep queues. */
export const FETCH_SWEEP_LIMIT = 50;
const ICON_TRIES = 2;
const IMAGE_TRIES = 2;
const URL_COLUMN_MAX = 8192;

const TRANSIENT_REASONS: ReadonlySet<BlockReason> = new Set(['dns', 'timeout', 'network']);

export interface LinkFetchDeps {
  items: Pick<ItemsService, 'get' | 'update'>;
  capture: Pick<CaptureService, 'resolveFinalUrl'>;
  /** Where the icon and the image go. Without it the job reads the page and skips them. */
  blobs?: Pick<BlobStore, 'put'>;
  /** The durable queue's `enqueue`. Without it a new bookmark stays `pending` until a sweep queues it. */
  enqueue?: (input: EnqueueInput) => { id: string; created: boolean };
  /** Replaces the production fetcher (specs). */
  fetch?: SafeFetch;
  /** Replaces the system resolver of every fetch (specs). */
  resolveAll?: ResolveAll;
}

export interface LinkFetchService {
  getSettings(): SaveSphereLinkFetchSettings;
  /** Stores the switch and audits `savesphere.settings-changed`. `invalid` for anything but `{ metadata: boolean }`. */
  updateSettings(input: unknown, actor: SaveSphereActor): SaveSphereLinkFetchSettings;
  /** The bookmark row of an item (`not-found` for a missing, trashed or non-bookmark item). */
  getBookmark(itemId: string): SaveSphereBookmark;
  /** Called after a capture created a bookmark: queues its fetch, or marks it `skipped` (`disabled`) when automatic fetching is off. */
  onBookmarkCreated(itemId: string): void;
  /** The owner's refresh: back to `pending`, queued at a higher priority, runs even when automatic fetching is off. Returns the bookmark. */
  refetch(itemId: string, actor: SaveSphereActor): SaveSphereBookmark;
  /** Queues up to `FETCH_SWEEP_LIMIT` pending bookmarks (the recovery path for a lost enqueue and for a restored Hub). Returns how many were queued or skipped. */
  sweep(): number;
  /** One run of the `capture.fetch-metadata` job. `attempt` is 1-based. */
  run(payload: unknown, attempt: number, signal?: AbortSignal): Promise<JobResult>;
}

interface BookmarkRow {
  item_id: string;
  url: string;
  normalized_url: string;
  final_url: string | null;
  site_name: string | null;
  description: string | null;
  icon_sha256: string | null;
  image_sha256: string | null;
  fetch_state: SaveSphereBookmarkFetchState;
  fetch_error: string | null;
  fetched_at: string | null;
  archive_state: SaveSphereBookmark['archiveState'];
  archive_error: string | null;
  title: string;
  trashed_at: string | null;
}

const SELECT_BOOKMARK = `SELECT b.item_id, b.url, b.normalized_url, b.final_url, b.site_name, b.description, b.icon_sha256, b.image_sha256, b.fetch_state, b.fetch_error, b.fetched_at, b.archive_state, b.archive_error,
  i.title, i.trashed_at FROM bookmarks b JOIN items i ON i.id = b.item_id WHERE b.item_id = ?`;

const toBookmark = (row: BookmarkRow): SaveSphereBookmark => ({
  itemId: row.item_id, url: row.url, normalizedUrl: row.normalized_url, finalUrl: row.final_url, siteName: row.site_name, description: row.description,
  iconSha256: row.icon_sha256, imageSha256: row.image_sha256, fetchState: row.fetch_state, fetchError: row.fetch_error, fetchedAt: row.fetched_at, archiveState: row.archive_state, archiveError: row.archive_error,
});

const acceptImage = (contentType: string | null): boolean => contentType === null || /^image\//i.test(contentType) || /^application\/(octet-stream|x-icon)/i.test(contentType);

/** The title a capture gives a bookmark that came with none (`CaptureService.titleOf`): its host name. */
const placeholderTitle = (url: string): string => clipText(hostOfUrl(url) ?? url, TITLE_MAX_LENGTH);

export function createLinkFetchService(ctx: SaveSphereContext, deps: LinkFetchDeps): LinkFetchService {
  const { db } = ctx;
  const fetcher = deps.fetch ?? safeFetch;

  function getSettings(): SaveSphereLinkFetchSettings {
    const row = db.prepare('SELECT value, updated_at FROM settings WHERE key = ?').get(SAVESPHERE_LINK_FETCH_KEY) as { value: string; updated_at: string } | undefined;
    if (row === undefined) return { metadata: true, updatedAt: null };
    try {
      const parsed = JSON.parse(row.value) as { metadata?: unknown };
      return { metadata: parsed.metadata !== false, updatedAt: row.updated_at };
    } catch {
      return { metadata: true, updatedAt: null };
    }
  }

  function updateSettings(input: unknown, actor: SaveSphereActor): SaveSphereLinkFetchSettings {
    const metadata = (input as { metadata?: unknown } | null)?.metadata;
    if (typeof metadata !== 'boolean') throw new SaveSphereError('invalid', 'The link-fetch setting needs a true or false "metadata".');
    commit(ctx, () => {
      const at = ctx.now();
      db.prepare('INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(SAVESPHERE_LINK_FETCH_KEY, JSON.stringify({ metadata }), iso(at));
      auditEvent(ctx, { event: 'savesphere.settings-changed', actor, at, dedupeKey: `settings.changed:${ctx.newId()}`, detail: { setting: SAVESPHERE_LINK_FETCH_KEY, metadata } });
    });
    return getSettings();
  }

  const rowOf = (itemId: string): BookmarkRow | undefined => db.prepare(SELECT_BOOKMARK).get(itemId) as BookmarkRow | undefined;

  function getBookmark(itemId: string): SaveSphereBookmark {
    const row = rowOf(itemId);
    if (row === undefined || row.trashed_at !== null) throw new SaveSphereError('not-found', 'That bookmark does not exist.');
    return toBookmark(row);
  }

  const setState = (itemId: string, state: SaveSphereBookmarkFetchState, error: string | null): void => {
    commit(ctx, () => {
      db.prepare('UPDATE bookmarks SET fetch_state = ?, fetch_error = ?, fetched_at = ? WHERE item_id = ?').run(state, error, iso(ctx.now()), itemId);
      feedBookmark(ctx, itemId);
    });
  };

  const queue = (itemId: string, manual: boolean): void => {
    deps.enqueue?.({
      kind: FETCH_METADATA_KIND, payload: manual ? { itemId, manual: true } : { itemId }, idempotencyKey: `${FETCH_METADATA_KIND}:${itemId}`,
      priority: manual ? 1 : 0, maxAttempts: FETCH_METADATA_MAX_ATTEMPTS,
    });
  };

  function onBookmarkCreated(itemId: string): void {
    if (!getSettings().metadata) { setState(itemId, 'skipped', 'disabled'); return; }
    queue(itemId, false);
  }

  function refetch(itemId: string, actor: SaveSphereActor): SaveSphereBookmark {
    const row = rowOf(itemId);
    if (row === undefined || row.trashed_at !== null) throw new SaveSphereError('not-found', 'That bookmark does not exist.');
    commit(ctx, () => {
      db.prepare("UPDATE bookmarks SET fetch_state = 'pending', fetch_error = NULL WHERE item_id = ?").run(itemId);
      feedBookmark(ctx, itemId);
      auditEvent(ctx, { event: 'savesphere.item-updated', actor, at: ctx.now(), dedupeKey: `item.refetch:${ctx.newId()}`, detail: { itemId, refetch: true } });
    });
    queue(itemId, true);
    return getBookmark(itemId);
  }

  function sweep(): number {
    const rows = db.prepare(
      `SELECT b.item_id AS id FROM bookmarks b JOIN items i ON i.id = b.item_id WHERE b.fetch_state = 'pending' AND i.trashed_at IS NULL ORDER BY i.created_at, i.id LIMIT ?`,
    ).all(FETCH_SWEEP_LIMIT) as unknown as Array<{ id: string }>;
    for (const { id } of rows) onBookmarkCreated(id);
    return rows.length;
  }

  // ---- The job ---------------------------------------------------------------------------------------------------------------------------------

  const noteBlocked = (itemId: string, event: BlockedEvent): void => auditFetchBlocked(ctx, itemId, event);

  interface Stored { sha256: string; size: number; created: boolean }

  /** Fetches one icon or image candidate and stores it. Best effort: anything wrong with it is `null`. */
  async function storeImage(url: string, kind: Extract<FetchKind, 'icon' | 'image'>, itemId: string, signal: AbortSignal | undefined): Promise<Stored | null> {
    if (deps.blobs === undefined || signal?.aborted === true) return null;
    try {
      const reply = await fetcher(url, { kind, accept: acceptImage, onBlocked: (event) => noteBlocked(itemId, event), ...(deps.resolveAll === undefined ? {} : { resolveAll: deps.resolveAll }) });
      if (reply.status < 200 || reply.status >= 300 || reply.body.length === 0 || sniffImage(reply.body) === null) return null;
      const put = await deps.blobs.put(reply.body, { maxBytes: kind === 'icon' ? 512 * 1024 : 5 * 1024 * 1024 });
      return { sha256: put.sha256, size: put.size, created: put.created };
    } catch {
      return null;
    }
  }

  async function firstImage(candidates: readonly string[], tries: number, kind: 'icon' | 'image', itemId: string, signal: AbortSignal | undefined): Promise<Stored | null> {
    for (const candidate of candidates.slice(0, tries)) {
      const stored = await storeImage(candidate, kind, itemId, signal);
      if (stored !== null) return stored;
    }
    return null;
  }

  function fail(itemId: string, state: Exclude<SaveSphereBookmarkFetchState, 'pending' | 'done'>, code: string): JobResult {
    setState(itemId, state, code);
    return { summary: `The link was not fetched (${state}: ${code}).`, data: { state, code } };
  }

  /** A transient failure is retried by the queue until the last attempt, then recorded as failed. */
  function transient(itemId: string, code: string, attempt: number): JobResult {
    if (attempt >= FETCH_METADATA_MAX_ATTEMPTS) return fail(itemId, 'failed', code);
    throw new Error(`The link could not be fetched (${code}); it will be retried.`);
  }

  function onFetchError(itemId: string, error: unknown, attempt: number): JobResult {
    if (error instanceof SafeFetchError) {
      if (GUARD_REASONS.has(error.reason)) return fail(itemId, 'blocked', error.reason);
      if (error.reason === 'content-type') return fail(itemId, 'skipped', 'not-html');
      if (error.reason === 'too-large') return fail(itemId, 'failed', 'too-large');
      if (error.reason === 'content-encoding') return fail(itemId, 'failed', 'compressed');
      if (TRANSIENT_REASONS.has(error.reason)) return transient(itemId, error.reason, attempt);
    }
    return transient(itemId, 'network', attempt);
  }

  async function run(payload: unknown, attempt: number, signal?: AbortSignal): Promise<JobResult> {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new PermanentJobError('The job payload must be an object.');
    const { itemId, manual } = payload as { itemId?: unknown; manual?: unknown };
    if (itemId === undefined) {
      const queued = sweep();
      return { summary: queued === 0 ? 'No bookmarks waiting for a fetch.' : `Queued ${queued} bookmark${queued === 1 ? '' : 's'} for a fetch.`, data: { queued } };
    }
    if (typeof itemId !== 'string' || itemId.length === 0 || itemId.length > 64) throw new PermanentJobError('The job payload "itemId" must be an item id.');
    const row = rowOf(itemId);
    if (row === undefined || row.trashed_at !== null) return { summary: 'The bookmark is gone; nothing to fetch.', data: { state: 'gone' } };
    if (row.fetch_state !== 'pending') return { summary: 'The bookmark was already processed.', data: { state: row.fetch_state } };
    if (manual !== true && !getSettings().metadata) return fail(itemId, 'skipped', 'disabled');

    let page;
    try {
      page = await fetcher(row.url, { kind: 'html', accept: isHtmlContentType, onBlocked: (event) => noteBlocked(itemId, event), ...(deps.resolveAll === undefined ? {} : { resolveAll: deps.resolveAll }) });
    } catch (error) {
      return onFetchError(itemId, error, attempt);
    }
    if (page.status === 429) return transient(itemId, 'rate-limited', attempt);
    if (page.status >= 500) return transient(itemId, 'http-5xx', attempt);
    if (page.status < 200 || page.status >= 300) return fail(itemId, 'failed', 'http-4xx');
    if (signal?.aborted === true) throw new Error('The fetch was interrupted; it will be retried.');

    const finalUrl = page.finalUrl.length <= URL_COLUMN_MAX ? page.finalUrl : null;
    const meta: LinkMetadata = parseLinkMetadata(decodeHtml(page.body, page.contentType), page.finalUrl);

    // PD-185: a short link's final URL is the dedupe key. The new item folds into an existing bookmark of that URL, or becomes the bookmark of it.
    const hostOfSubmitted = hostOfUrl(row.url);
    if (finalUrl !== null && hostOfSubmitted !== null && isShortLinkHost(hostOfSubmitted)) {
      const folded = deps.capture.resolveFinalUrl(itemId, finalUrl, SYSTEM_ACTOR);
      if (folded.folded) {
        commit(ctx, () => {
          db.prepare("UPDATE bookmarks SET final_url = ?, fetch_state = 'done', fetch_error = NULL, fetched_at = ? WHERE item_id = ?").run(finalUrl, iso(ctx.now()), itemId);
          feedBookmark(ctx, itemId);
        });
        return { summary: 'The link already had a bookmark; it was marked as seen again.', data: { state: 'done', folded: true } };
      }
    }

    const icon = await firstImage(meta.iconCandidates, ICON_TRIES, 'icon', itemId, signal);
    const image = await firstImage(meta.imageCandidates, IMAGE_TRIES, 'image', itemId, signal);

    const recorded = commit(ctx, (): boolean => {
      const current = db.prepare('SELECT b.icon_sha256, b.image_sha256, i.trashed_at FROM bookmarks b JOIN items i ON i.id = b.item_id WHERE b.item_id = ?').get(itemId) as
        { icon_sha256: string | null; image_sha256: string | null; trashed_at: string | null } | undefined;
      if (current === undefined || current.trashed_at !== null) return false; // trashed or purged while fetching: the stored blobs are collected by the ordinary garbage collector
      const at = ctx.now();
      const nextIcon = icon?.sha256 ?? current.icon_sha256;
      const nextImage = image?.sha256 ?? current.image_sha256;
      for (const stored of [icon, image]) {
        if (stored === null) continue;
        recordBlob(db, { sha256: stored.sha256, size: stored.size, now: at, created: stored.created });
        addBlobRef(db, { sha256: stored.sha256, ownerKind: 'bookmark', ownerId: itemId, now: at });
      }
      // A refetch that found a new icon or image releases the old one (unless the other slot still uses the same blob).
      const keep = new Set([nextIcon, nextImage]);
      for (const old of [current.icon_sha256, current.image_sha256]) {
        if (old !== null && !keep.has(old)) removeBlobRef(db, { sha256: old, ownerKind: 'bookmark', ownerId: itemId, now: at });
      }
      db.prepare(
        `UPDATE bookmarks SET final_url = ?, site_name = ?, description = ?, icon_sha256 = ?, image_sha256 = ?, fetch_state = 'done', fetch_error = NULL, fetched_at = ? WHERE item_id = ?`,
      ).run(finalUrl, meta.siteName, meta.description, nextIcon, nextImage, iso(at), itemId);
      feedBookmark(ctx, itemId);
      return true;
    });
    if (!recorded) return { summary: 'The bookmark was removed while its page was fetched.', data: { state: 'gone' } };

    // The readable-text snapshot (Milestone 896 part B) is its own job: it refetches the page, because no full-page HTML is kept. Video and social pages keep their metadata only; a queue failure never fails this job.
    const readableHost = hostOfUrl(finalUrl ?? row.url);
    if (readableHost === null || !isMetadataOnlyHost(readableHost)) {
      try { deps.enqueue?.(readableTextJob(itemId, manual === true)); } catch { /* the readable-text job is best effort */ }
    }

    // The page's title replaces the host-name placeholder, never an owner's own title.
    if (meta.title !== null) {
      const item = deps.items.get(itemId);
      if (item !== undefined && item.trashedAt === null && item.title === placeholderTitle(row.url)) {
        try { deps.items.update(itemId, { basedOnRevision: item.revision, patch: { title: meta.title } }, SYSTEM_ACTOR); } catch { /* the owner edited it meanwhile */ }
      }
    }
    return { summary: 'Fetched the link details.', data: { state: 'done', icon: icon !== null, image: image !== null, title: meta.title !== null } };
  }

  return {
    getSettings, updateSettings, getBookmark, onBookmarkCreated, refetch, sweep, run,
  };
}
