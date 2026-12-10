import Type, { type Static } from 'typebox';
import { SaveSphereBookmark } from './savesphere-capture.schema.js';
import { HUB_SAVESPHERE_PATH } from './savesphere-notes.schema.js';

/**
 * "Archive original" for video and social bookmarks (32-SS3, Milestone 897, PD-191, PD-199). Credential: the OWNER on every route (owner cookie with CSRF in the browser, owner bearer on
 * desktop), and the PUT of the settings also needs a recent step-up, because it chooses the executables the Hub starts. DUDE-DevTools never bundles or downloads `yt-dlp`: the owner installs it
 * and sets its absolute path here, optionally with a JavaScript runtime (`deno`, `node`, `bun` or `quickjs`; real YouTube downloads need one) and `ffmpeg`.
 *
 * - `POST /api/v1/savesphere/bookmarks/:id/archive`   the owner's per-item request. It either queues the `capture.archive-original` job (`archiveState` `pending`) or, when the job cannot
 *                                                     run, records why at once (`refused` with a closed `archiveError`: `disabled`, `needs-yt-dlp`, `needs-js-runtime`, `host-not-allowed`).
 *                                                     Answers the bookmark. An item already archived is returned unchanged; a pending one is queued again (the queue de-duplicates). A trashed,
 *                                                     unknown or non-bookmark item is 404. Audited as `savesphere.archive-refused` when refused; the job audits `savesphere.archive-completed`.
 * - `GET|PUT /api/v1/savesphere/settings/archive`     the settings. PUT replaces them (step-up), checks that every path is an absolute path to an existing file and that `yt-dlp` answers
 *                                                     `--version` with a `YYYY.MM.DD` string (a wrong executable is refused with 400), and audits `savesphere.settings-changed` (flags and
 *                                                     numbers, never a path).
 *
 * The result of a successful run is an attachment of the bookmark with the role `original`, named by its hash.
 */
export const HUB_SAVESPHERE_ARCHIVE_SETTINGS_PATH = `${HUB_SAVESPHERE_PATH}/settings/archive`;
export const saveSphereBookmarkArchivePath = (id: string): string => `${HUB_SAVESPHERE_PATH}/bookmarks/${encodeURIComponent(id)}/archive`;
/** The key of the archive settings in the `settings` table (migration 0011). */
export const SAVESPHERE_ARCHIVE_KEY = 'capture.archive';

/** The closed reasons an archive did not happen (`bookmarks.archive_error`, migration 0017). Never a message, a URL or an address. */
export const SAVESPHERE_ARCHIVE_ERROR_CODES = [
  'disabled', 'needs-yt-dlp', 'needs-js-runtime', 'host-not-allowed', 'address', 'needs-sign-in', 'unsupported', 'timeout', 'too-large', 'no-file', 'failed',
] as const;
export type SaveSphereArchiveErrorCode = (typeof SAVESPHERE_ARCHIVE_ERROR_CODES)[number];

/** The cap on one archive's bytes (output and temporary files together) and the wall-clock limit, with their owner-adjustable range (PD-191: 2 GiB and 30 minutes by default). */
export const SAVESPHERE_ARCHIVE_MAX_BYTES_DEFAULT = 2 * 1024 ** 3;
export const SAVESPHERE_ARCHIVE_MAX_BYTES_MIN = 16 * 1024 ** 2;
export const SAVESPHERE_ARCHIVE_MAX_BYTES_MAX = 50 * 1024 ** 3;
export const SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_DEFAULT = 30 * 60;
export const SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MIN = 60;
export const SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MAX = 2 * 60 * 60;
export const SAVESPHERE_ARCHIVE_PATH_MAX = 1024;

const NullablePath = Type.Union([Type.String({ minLength: 1, maxLength: SAVESPHERE_ARCHIVE_PATH_MAX }), Type.Null()]);

export const SaveSphereArchiveSettings = Type.Object(
  {
    /** The master switch. Default false: nothing runs until the owner has installed `yt-dlp`, set its path and turned this on. */
    enabled: Type.Boolean(),
    ytDlpPath: NullablePath,
    /** The version `--version` answered when the path was saved (`YYYY.MM.DD`), or null with no path. */
    ytDlpVersion: Type.Union([Type.String({ minLength: 1, maxLength: 40 }), Type.Null()]),
    jsRuntimePath: NullablePath,
    ffmpegPath: NullablePath,
    maxBytes: Type.Integer({ minimum: SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, maximum: SAVESPHERE_ARCHIVE_MAX_BYTES_MAX }),
    timeoutSeconds: Type.Integer({ minimum: SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MIN, maximum: SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MAX }),
    updatedAt: Type.Union([Type.String({ minLength: 1, maxLength: 40 }), Type.Null()]),
  },
  { additionalProperties: false },
);
export type SaveSphereArchiveSettings = Static<typeof SaveSphereArchiveSettings>;

export const SaveSphereArchiveSettingsRequest = Type.Object(
  {
    enabled: Type.Boolean(),
    ytDlpPath: NullablePath,
    jsRuntimePath: NullablePath,
    ffmpegPath: NullablePath,
    maxBytes: Type.Integer({ minimum: SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, maximum: SAVESPHERE_ARCHIVE_MAX_BYTES_MAX }),
    timeoutSeconds: Type.Integer({ minimum: SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MIN, maximum: SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MAX }),
  },
  { additionalProperties: false },
);
export type SaveSphereArchiveSettingsRequest = Static<typeof SaveSphereArchiveSettingsRequest>;

export const SaveSphereBookmarkArchiveResponse = SaveSphereBookmark;
export type SaveSphereBookmarkArchiveResponse = Static<typeof SaveSphereBookmarkArchiveResponse>;
