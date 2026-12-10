import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  SAVESPHERE_ARCHIVE_KEY, SAVESPHERE_ARCHIVE_MAX_BYTES_DEFAULT, SAVESPHERE_ARCHIVE_MAX_BYTES_MAX, SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, SAVESPHERE_ARCHIVE_PATH_MAX,
  SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_DEFAULT, SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MAX, SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MIN,
} from '@dude-devtools/contracts/hub';
import type { SaveSphereArchiveErrorCode, SaveSphereArchiveSettings, SaveSphereBookmark } from '@dude-devtools/contracts/hub';
import { hostOfUrl } from '@dude-devtools/savesphere';
import { BlobTooLargeError } from '../../blobs/blob-store.js';
import type { BlobStore } from '../../blobs/blob-store.js';
import type { ResolveAll } from '../../net/safe-fetch/index.js';
import { PermanentJobError } from '../../queue/job-error.js';
import type { JobResult } from '../../queue/job-kinds.js';
import type { EnqueueInput } from '../../queue/job-queue.js';
import { SYSTEM_ACTOR, SaveSphereError, auditEvent, commit, iso } from '../context.js';
import type { SaveSphereActor, SaveSphereContext } from '../context.js';
import { feedBookmark } from '../capture/bookmark-rows.js';
import type { AttachmentsService } from '../attachments-service.js';
import type { LinkFetchService } from '../capture/link-fetch-service.js';
import { auditFetchBlocked } from '../capture/fetch-audit.js';
import { checkArchiveTarget, detectYtDlpVersion, directLauncher, runArchive } from './archive-runner.js';
import type { ArchiveRunResult, Launcher } from './archive-runner.js';

/**
 * "Archive original" of a video or social bookmark (32-SS3, Milestone 897, PD-191, PD-199): the job `capture.archive-original`, its settings and the owner's request.
 *
 * **What it is.** The owner installs `yt-dlp` and sets its absolute path (and, optionally, a JavaScript runtime and `ffmpeg`) in the settings; DUDE-DevTools never bundles or downloads it. The
 * owner then asks for ONE bookmark at a time (`request`, the toggle on the item). Nothing starts a run by itself: capture, refetch and the sweep never queue an archive. The run is
 * `archive-runner.ts` (the sandbox rules, the byte watcher, the tree kill); this file decides what the owner may ask for, queues the job, stores the result and records the outcome.
 *
 * **State.** `bookmarks.archive_state` is `none` (never asked), `pending` (queued or running), `done` (the video is the bookmark's `original` attachment), `failed` (it ran and did not
 * produce a file) or `refused` (it could not run, or the platform asked for a sign-in), with `archive_error` one closed code (`SAVESPHERE_ARCHIVE_ERROR_CODES`, never a message, a URL or an
 * address). `needs-yt-dlp`, `needs-js-runtime`, `needs-sign-in`, `disabled` and `host-not-allowed` are `refused`; `timeout`, `too-large`, `unsupported`, `no-file` and `failed` are `failed`.
 * A failed or refused item can be asked again. An item that is `done` is returned unchanged. Only `refused` is audited (`savesphere.archive-refused`: item id and code); a finished
 * archive audits `savesphere.archive-completed` (item id and size). Neither carries a URL, a host or a name.
 *
 * **The result** is stored through the blob store as a stream (a video is never held in memory), as an attachment of the bookmark with the role `original` (PD-130: thinning never touches it)
 * and a name made from its hash (`archive-<16 hex>.<ext>`, the extension from a closed list): the file name `yt-dlp` chose is not trusted.
 *
 * **Staging.** Every run gets its own directory under `stagingDir`, removed on every exit path (success, failure, timeout, cap, abort, a blob error). `recover()` removes what a crashed
 * Hub left. One archive runs at a time (a download is bandwidth and disk heavy): a second job re-queues itself 30 seconds later instead of holding a queue slot.
 *
 * **Destructive-Action Contract (PD-191, decided at Milestone 897).** The contract covers tools that mutate the owner's filesystem, processes, registry or databases. This job does not:
 * it writes only into its own staging directory and the Hub's blob store (additive, content-addressed; nothing existing is changed or deleted) and it spawns a process the owner
 * chose. So it has no `ConsequenceClass` and no preview/confirm pair. The boundaries that matter are enforced instead: the executable paths change only through the owner's step-up PUT,
 * which runs the executable once for `--version`; a run starts only from the owner's explicit per-item request (a spec asserts that capture and refetch never queue one); and the
 * caps, the closed host list and the sandbox bound what it can do.
 */
export const ARCHIVE_KIND = 'capture.archive-original';
export const ARCHIVE_MAX_ATTEMPTS = 2;
/** One attempt: the longest owner-set time limit plus the hashing and copying of the file, with room. */
export const ARCHIVE_JOB_TIMEOUT_MS = (SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MAX + 20 * 60) * 1000;
export const ARCHIVE_BUSY_DELAY_MS = 30_000;
/** How many times a job waits for the one archive slot (30 s each: four hours) before it gives up. */
export const ARCHIVE_BUSY_MAX_WAITS = 480;
const BLOB_SLACK_BYTES = 1024 * 1024;

/** The extensions a result may keep (and the media type each gets); anything else is stored as `.bin`. */
const MEDIA_TYPES: Readonly<Record<string, string>> = {
  mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mov: 'video/quicktime', avi: 'video/x-msvideo', flv: 'video/x-flv', ts: 'video/mp2t', '3gp': 'video/3gpp',
  m4a: 'audio/mp4', mp3: 'audio/mpeg', opus: 'audio/opus', ogg: 'audio/ogg', wav: 'audio/wav', aac: 'audio/aac',
};
const JS_RUNTIME_NAMES: ReadonlySet<string> = new Set(['deno', 'node', 'bun', 'quickjs']);

const REFUSED_CODES: ReadonlySet<SaveSphereArchiveErrorCode> = new Set(['disabled', 'needs-yt-dlp', 'needs-js-runtime', 'host-not-allowed', 'address', 'needs-sign-in']);

export interface ArchiveDeps {
  attachments: Pick<AttachmentsService, 'addStoredBlob'>;
  linkFetch: Pick<LinkFetchService, 'getBookmark'>;
  blobs: Pick<BlobStore, 'put'>;
  /** A directory the service may create per-run directories in (`<storage>/workers/archive`). */
  stagingDir: string;
  /** The durable queue's `enqueue`. Without it a requested archive stays `pending`. */
  enqueue?: (input: EnqueueInput) => { id: string; created: boolean };
  /** Replaces how the process is started (specs: `node <fake yt-dlp>`). */
  launch?: Launcher;
  /** Replaces the system resolver of the entry host check (specs). */
  resolveAll?: ResolveAll;
  /** Specs: the platform the tree kill believes it is on, and the kill itself. */
  platform?: NodeJS.Platform;
  killTree?: (pid: number) => boolean;
  /** Specs: a faster byte watcher. */
  pollMs?: number;
}

export interface ArchiveService {
  getSettings(): SaveSphereArchiveSettings;
  /**
   * Replaces the settings. Every path must be absolute (no `..`, no network path), an existing file; the JavaScript runtime must be named `deno`, `node`, `bun` or `quickjs` and `ffmpeg` must
   * be named `ffmpeg`; `yt-dlp` is run once with `--version` and must answer `YYYY.MM.DD`. `invalid` otherwise. Turning archiving on needs a `yt-dlp` path. Audits `savesphere.settings-changed`.
   */
  updateSettings(input: unknown, actor: SaveSphereActor): Promise<SaveSphereArchiveSettings>;
  /** The owner's request for one bookmark: queues the job, or records why it cannot run (`refused`). Returns the bookmark. `not-found` for a missing, trashed or non-bookmark item. */
  request(itemId: string, actor: SaveSphereActor): SaveSphereBookmark;
  /** One run of the `capture.archive-original` job. `attempt` is 1-based. */
  run(payload: unknown, attempt: number, signal?: AbortSignal): Promise<JobResult>;
  /** Removes the per-run directories a crashed Hub left under the staging directory (startup). Returns how many. */
  recover(): Promise<number>;
}

interface Row {
  url: string;
  archive_state: SaveSphereBookmark['archiveState'];
  trashed_at: string | null;
}

interface StoredSettings {
  enabled?: unknown; ytDlpPath?: unknown; ytDlpVersion?: unknown; jsRuntimePath?: unknown; ffmpegPath?: unknown; maxBytes?: unknown; timeoutSeconds?: unknown;
}

const defaults = (): SaveSphereArchiveSettings => ({
  enabled: false, ytDlpPath: null, ytDlpVersion: null, jsRuntimePath: null, ffmpegPath: null,
  maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_DEFAULT, timeoutSeconds: SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_DEFAULT, updatedAt: null,
});

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 && value.length <= SAVESPHERE_ARCHIVE_PATH_MAX ? value : null);
const intIn = (value: unknown, min: number, max: number, fallback: number): number => (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback);

function extensionOf(file: string): string {
  const ext = path.extname(file).slice(1).toLowerCase();
  return Object.hasOwn(MEDIA_TYPES, ext) ? ext : 'bin';
}

export function createArchiveService(ctx: SaveSphereContext, deps: ArchiveDeps): ArchiveService {
  const { db } = ctx;
  const launch = deps.launch ?? directLauncher;
  let active = false;

  function getSettings(): SaveSphereArchiveSettings {
    const row = db.prepare('SELECT value, updated_at FROM settings WHERE key = ?').get(SAVESPHERE_ARCHIVE_KEY) as { value: string; updated_at: string } | undefined;
    if (row === undefined) return defaults();
    try {
      const parsed = JSON.parse(row.value) as StoredSettings;
      const base = defaults();
      return {
        enabled: parsed.enabled === true, ytDlpPath: stringOrNull(parsed.ytDlpPath), ytDlpVersion: stringOrNull(parsed.ytDlpVersion), jsRuntimePath: stringOrNull(parsed.jsRuntimePath),
        ffmpegPath: stringOrNull(parsed.ffmpegPath), maxBytes: intIn(parsed.maxBytes, SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, SAVESPHERE_ARCHIVE_MAX_BYTES_MAX, base.maxBytes),
        timeoutSeconds: intIn(parsed.timeoutSeconds, SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MIN, SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MAX, base.timeoutSeconds), updatedAt: row.updated_at,
      };
    } catch {
      return defaults();
    }
  }

  /** A path the owner typed: absolute, local, no `..`, an existing regular file. The message names the setting, never the path. */
  function checkFile(value: string | null, label: string, nameOk: (base: string) => boolean, nameHint: string): string | null {
    if (value === null) return null;
    const invalid = (why: string): never => { throw new SaveSphereError('invalid', `The ${label} path ${why}.`); };
    if (value.length > SAVESPHERE_ARCHIVE_PATH_MAX || value.includes('\0')) return invalid('is not valid');
    if (!path.isAbsolute(value) || /^[\\/]{2}/.test(value)) return invalid('must be the full path of a file on this computer');
    if (value.split(/[\\/]/).includes('..')) return invalid('must not contain ".."');
    let stats;
    try { stats = statSync(value); } catch { return invalid('does not exist'); }
    if (!stats.isFile()) return invalid('is not a file');
    if (!nameOk(path.basename(value, path.extname(value)).toLowerCase())) return invalid(`must be ${nameHint}`);
    return value;
  }

  async function updateSettings(input: unknown, actor: SaveSphereActor): Promise<SaveSphereArchiveSettings> {
    const body = (typeof input === 'object' && input !== null ? input : {}) as StoredSettings;
    const { enabled } = body;
    if (typeof enabled !== 'boolean') throw new SaveSphereError('invalid', 'The archive settings need "enabled".');
    const maxBytes = intIn(body.maxBytes, SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, SAVESPHERE_ARCHIVE_MAX_BYTES_MAX, -1);
    const timeoutSeconds = intIn(body.timeoutSeconds, SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MIN, SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MAX, -1);
    if (maxBytes < 0) throw new SaveSphereError('invalid', 'The size cap is outside its range.');
    if (timeoutSeconds < 0) throw new SaveSphereError('invalid', 'The time limit is outside its range.');
    const ytDlpPath = checkFile(body.ytDlpPath === undefined ? null : stringOrNull(body.ytDlpPath), 'yt-dlp', () => true, '');
    const jsRuntimePath = checkFile(body.jsRuntimePath === undefined ? null : stringOrNull(body.jsRuntimePath), 'JavaScript runtime', (name) => JS_RUNTIME_NAMES.has(name), 'deno, node, bun or quickjs');
    const ffmpegPath = checkFile(body.ffmpegPath === undefined ? null : stringOrNull(body.ffmpegPath), 'ffmpeg', (name) => name === 'ffmpeg', 'ffmpeg');
    if (enabled && ytDlpPath === null) throw new SaveSphereError('invalid', 'Set the yt-dlp path before turning archiving on.');

    let ytDlpVersion: string | null = null;
    if (ytDlpPath !== null) {
      await mkdir(deps.stagingDir, { recursive: true });
      const scratch = await mkdtemp(path.join(deps.stagingDir, 'version-'));
      try { ytDlpVersion = await detectYtDlpVersion(ytDlpPath, scratch, launch); } finally { await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
      if (ytDlpVersion === null) throw new SaveSphereError('invalid', 'That file did not answer like yt-dlp (its --version must be a YYYY.MM.DD date).');
    }

    commit(ctx, () => {
      const at = ctx.now();
      db.prepare('INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(SAVESPHERE_ARCHIVE_KEY, JSON.stringify({ enabled, ytDlpPath, ytDlpVersion, jsRuntimePath, ffmpegPath, maxBytes, timeoutSeconds }), iso(at));
      auditEvent(ctx, {
        event: 'savesphere.settings-changed', actor, at, dedupeKey: `settings.changed:${ctx.newId()}`,
        detail: { setting: SAVESPHERE_ARCHIVE_KEY, enabled, ytDlp: ytDlpPath !== null, jsRuntime: jsRuntimePath !== null, ffmpeg: ffmpegPath !== null, maxBytes, timeoutSeconds, ...(ytDlpVersion === null ? {} : { version: ytDlpVersion }) },
      });
    });
    return getSettings();
  }

  const rowOf = (itemId: string): Row | undefined =>
    db.prepare('SELECT b.url AS url, b.archive_state AS archive_state, i.trashed_at AS trashed_at FROM bookmarks b JOIN items i ON i.id = b.item_id WHERE b.item_id = ?').get(itemId) as Row | undefined;

  const setState = (itemId: string, state: SaveSphereBookmark['archiveState'], code: SaveSphereArchiveErrorCode | null): void => {
    commit(ctx, () => {
      db.prepare('UPDATE bookmarks SET archive_state = ?, archive_error = ? WHERE item_id = ?').run(state, code, itemId);
      feedBookmark(ctx, itemId);
    });
  };

  /** Records a refusal (state, code and the audit row) in one transaction. */
  function refuse(itemId: string, code: SaveSphereArchiveErrorCode, actor: SaveSphereActor): void {
    commit(ctx, () => {
      setState(itemId, 'refused', code);
      auditEvent(ctx, { event: 'savesphere.archive-refused', outcome: 'denied', actor, at: ctx.now(), dedupeKey: `archive.refused:${ctx.newId()}`, detail: { itemId, reason: code } });
    });
  }

  /** What stops a run before it starts, from the settings and the URL alone (no I/O besides a stat of the executable). */
  function preflight(url: string, settings: SaveSphereArchiveSettings): SaveSphereArchiveErrorCode | null {
    if (!settings.enabled) return 'disabled';
    if (settings.ytDlpPath === null || !existsSync(settings.ytDlpPath)) return 'needs-yt-dlp';
    const target = checkArchiveTarget(url, settings.jsRuntimePath !== null);
    return target.ok ? null : target.code;
  }

  const jobFor = (itemId: string, wait = 0): EnqueueInput => ({
    kind: ARCHIVE_KIND, payload: wait === 0 ? { itemId } : { itemId, wait }, idempotencyKey: wait === 0 ? `${ARCHIVE_KIND}:${itemId}` : `${ARCHIVE_KIND}:${itemId}:wait${wait}`,
    priority: wait === 0 ? 1 : 0, maxAttempts: ARCHIVE_MAX_ATTEMPTS, ...(wait === 0 ? {} : { runAfter: ctx.now() + ARCHIVE_BUSY_DELAY_MS }),
  });

  function request(itemId: string, actor: SaveSphereActor): SaveSphereBookmark {
    const row = rowOf(itemId);
    if (row === undefined || row.trashed_at !== null) throw new SaveSphereError('not-found', 'That bookmark does not exist.');
    if (row.archive_state === 'done') return deps.linkFetch.getBookmark(itemId);
    const code = preflight(row.url, getSettings());
    if (code !== null) {
      refuse(itemId, code, actor);
      return deps.linkFetch.getBookmark(itemId);
    }
    commit(ctx, () => setState(itemId, 'pending', null));
    try {
      deps.enqueue?.(jobFor(itemId));
    } catch (error) {
      commit(ctx, () => setState(itemId, 'failed', 'failed'));
      throw error;
    }
    return deps.linkFetch.getBookmark(itemId);
  }

  // ---- The job ---------------------------------------------------------------------------------------------------------------------------------

  /** Stores the finished file and records `done`. Returns false when the bookmark was removed while it ran. */
  async function storeResult(itemId: string, file: { path: string; bytes: number }, maxBytes: number): Promise<boolean> {
    const put = await deps.blobs.put(createReadStream(file.path), { maxBytes: maxBytes + BLOB_SLACK_BYTES });
    const ext = extensionOf(file.path);
    return commit(ctx, (): boolean => {
      const row = rowOf(itemId);
      if (row === undefined || row.trashed_at !== null) return false; // removed while it ran: the stored blob is collected by the ordinary garbage collector
      try {
        deps.attachments.addStoredBlob(itemId, { sha256: put.sha256, size: put.size, created: put.created, name: `archive-${put.sha256.slice(0, 16)}.${ext}`, mediaType: MEDIA_TYPES[ext] ?? 'application/octet-stream', role: 'original' }, SYSTEM_ACTOR);
      } catch (error) {
        if (!(error instanceof SaveSphereError && error.code === 'exists')) throw error; // it already has an original: the state is still made consistent below
      }
      setState(itemId, 'done', null);
      auditEvent(ctx, { event: 'savesphere.archive-completed', actor: SYSTEM_ACTOR, at: ctx.now(), dedupeKey: `archive.completed:${itemId}:${put.sha256.slice(0, 16)}`, detail: { itemId, size: put.size } });
      return true;
    });
  }

  const result = (state: string, summary: string, data: Record<string, unknown> = {}): JobResult => ({ summary, data: { state, ...data } });

  /** The last attempt records a failure; an earlier one lets the queue retry. */
  function transient(itemId: string, attempt: number, error: unknown): JobResult {
    if (attempt >= ARCHIVE_MAX_ATTEMPTS) {
      commit(ctx, () => setState(itemId, 'failed', 'failed'));
      return result('failed', 'The original was not archived (failed).', { code: 'failed' });
    }
    throw error instanceof Error ? error : new Error('The archive failed; it will be retried.');
  }

  async function run(payload: unknown, attempt: number, signal?: AbortSignal): Promise<JobResult> {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new PermanentJobError('The job payload must be an object.');
    const { itemId, wait } = payload as { itemId?: unknown; wait?: unknown };
    if (typeof itemId !== 'string' || itemId.length === 0 || itemId.length > 64) throw new PermanentJobError('The job payload "itemId" must be an item id.');
    const waits = typeof wait === 'number' && Number.isInteger(wait) && wait > 0 ? wait : 0;
    const row = rowOf(itemId);
    if (row === undefined || row.trashed_at !== null) return result('gone', 'The bookmark is gone; nothing to archive.');
    if (row.archive_state !== 'pending') return result(row.archive_state, 'The bookmark was already processed.');
    const settings = getSettings();
    const refusal = preflight(row.url, settings);
    if (refusal !== null) {
      refuse(itemId, refusal, SYSTEM_ACTOR);
      return result('refused', `The original was not archived (${refusal}).`, { code: refusal });
    }
    if (active) {
      if (waits >= ARCHIVE_BUSY_MAX_WAITS) {
        commit(ctx, () => setState(itemId, 'failed', 'failed'));
        return result('failed', 'The original was not archived (another archive kept the slot).', { code: 'failed' });
      }
      deps.enqueue?.(jobFor(itemId, waits + 1));
      return result('deferred', 'Another archive is running; this one will start after it.');
    }

    active = true;
    let outcome: ArchiveRunResult;
    let stored: boolean | null = null;
    try {
      await mkdir(deps.stagingDir, { recursive: true });
      const dir = await mkdtemp(path.join(deps.stagingDir, 'job-'));
      try {
        outcome = await runArchive({
          ytDlpPath: settings.ytDlpPath as string, url: row.url, stagingDir: dir, maxBytes: settings.maxBytes, timeoutMs: settings.timeoutSeconds * 1000,
          ...(settings.jsRuntimePath === null ? {} : { jsRuntimePath: settings.jsRuntimePath }), ...(settings.ffmpegPath === null ? {} : { ffmpegPath: settings.ffmpegPath }),
          ...(deps.pollMs === undefined ? {} : { pollMs: deps.pollMs }), ...(signal === undefined ? {} : { signal }),
        }, {
          launch, ...(deps.resolveAll === undefined ? {} : { resolveAll: deps.resolveAll }), ...(deps.platform === undefined ? {} : { platform: deps.platform }),
          ...(deps.killTree === undefined ? {} : { killTree: deps.killTree }),
        });
        if (outcome.outcome === 'completed' && outcome.file !== undefined) {
          try {
            stored = await storeResult(itemId, outcome.file, settings.maxBytes);
          } catch (error) {
            if (error instanceof BlobTooLargeError) { commit(ctx, () => setState(itemId, 'failed', 'too-large')); return result('failed', 'The original was not archived (too-large).', { code: 'too-large' }); }
            return transient(itemId, attempt, error);
          }
        }
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // every exit path: success, failure, cap, abort, a blob error
      }
    } finally {
      active = false;
    }

    if (outcome.outcome === 'aborted') throw new Error('The archive was interrupted; it will be retried.');
    if (outcome.outcome === 'completed') {
      if (stored === false) return result('gone', 'The bookmark was removed while its original was archived.');
      return result('done', 'Archived the original.', { size: outcome.file?.bytes ?? 0 });
    }
    const code = outcome.code ?? 'failed';
    if (code === 'address') {
      const host = hostOfUrl(row.url);
      auditFetchBlocked(ctx, itemId, { reason: 'address', host: host ?? '', hop: 0 });
    }
    if (REFUSED_CODES.has(code)) refuse(itemId, code, SYSTEM_ACTOR);
    else commit(ctx, () => setState(itemId, 'failed', code));
    return result(REFUSED_CODES.has(code) ? 'refused' : 'failed', `The original was not archived (${code}).`, { code });
  }

  async function recover(): Promise<number> {
    if (!existsSync(deps.stagingDir)) return 0;
    let removed = 0;
    for (const name of readdirSync(deps.stagingDir)) {
      if (!/^(job|version)-/.test(name)) continue;
      await rm(path.join(deps.stagingDir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      removed += 1;
    }
    return removed;
  }

  return { getSettings, updateSettings, request, run, recover };
}
