import Type, { type Static } from 'typebox';
import { HUB_SAVESPHERE_PATH, SAVESPHERE_ID_PATTERN } from './savesphere-notes.schema.js';

/**
 * The SaveSphere capture contract (32-SS3, Milestone 893, PD-182 to PD-185): the wire schema of the `CaptureEnvelope` of `@dude-devtools/savesphere`, the answer of the capture
 * routes, and the inbox and bookmark shapes the later milestones return. SCHEMAS AND TYPES ONLY: the routes are built at Milestone 895 and the service at Milestone 894.
 *
 * Routes the schemas are for (PD-184), all calling one `CaptureService`:
 * - `POST /api/v1/savesphere/captures` with the OWNER session (Hub web), and the same path with the DEVICE credential and the `savesphere` category (desktop Agent, Android);
 * - `POST /api/v1/ingest/captures` with an ingest token holding `ingest:capture`.
 * The first post of an idempotency key answers 201, a replay of the same key answers 200 with `duplicate: true`, both with `SaveSphereCaptureResponse`; a client treats any 2xx as done.
 *
 * The mirrored vocabularies (`SAVESPHERE_CAPTURE_CHANNELS`, the inbox reasons and the receipt outcomes) are the closed sets of `@dude-devtools/savesphere`; the contracts package does not
 * depend on it, so `apps/hub/src/savesphere/capture-contract-parity.spec.ts` fails if they drift apart.
 */
export const HUB_SAVESPHERE_CAPTURE_PATH = `${HUB_SAVESPHERE_PATH}/captures`;
export const HUB_INGEST_CAPTURE_PATH = '/api/v1/ingest/captures';
/** The capture routes' scoped body limit (PD-202): 256 KiB of text plus the envelope and JSON escaping. Everything else stays at 64 KiB; files ride the resumable uploads. */
export const SAVESPHERE_CAPTURE_BODY_LIMIT = 512 * 1024;
/**
 * The channels a public capture route accepts (Milestone 895). The server-side channels (`mail-forward`, `gmail`, `graph-mail`, `teams`, `imap`) are produced by Hub code that
 * derives its own idempotency key from `channel:sourceId`, which is guessable, so no HTTP caller may claim one. An ingest token is a script, an extension or a shortcut and
 * captures as `ingest` only.
 */
export const SAVESPHERE_PUBLIC_CAPTURE_CHANNELS = ['quick', 'share-android', 'share-pwa', 'drop', 'watch-folder', 'bookmarklet'] as const;
export const SAVESPHERE_INGEST_CAPTURE_CHANNELS = ['ingest'] as const;

/** Where a capture came from (PD-184), closed. */
export const SAVESPHERE_CAPTURE_CHANNELS = [
  'quick', 'share-android', 'share-pwa', 'drop', 'ingest', 'mail-forward', 'gmail', 'graph-mail', 'teams', 'imap', 'watch-folder', 'bookmarklet',
] as const;
export type SaveSphereCaptureChannel = (typeof SAVESPHERE_CAPTURE_CHANNELS)[number];
/** Why an item is in the inbox (PD-183), closed. */
export const SAVESPHERE_INBOX_REASONS = ['capture', 'duplicate', 'needs-review', 'import-report'] as const;
export type SaveSphereInboxReason = (typeof SAVESPHERE_INBOX_REASONS)[number];
/** What a receipt records (PD-185): a new item, or an existing one seen again. A replay of a key is `duplicate: true` on the response, never an outcome. */
export const SAVESPHERE_CAPTURE_OUTCOMES = ['created', 'seen-again'] as const;
export type SaveSphereCaptureOutcome = (typeof SAVESPHERE_CAPTURE_OUTCOMES)[number];
export const SAVESPHERE_CAPTURE_EVENT_KINDS = ['captured', 'seen-again'] as const;
export type SaveSphereCaptureEventKind = (typeof SAVESPHERE_CAPTURE_EVENT_KINDS)[number];
export const SAVESPHERE_BOOKMARK_FETCH_STATES = ['pending', 'done', 'failed', 'blocked', 'skipped'] as const;
export type SaveSphereBookmarkFetchState = (typeof SAVESPHERE_BOOKMARK_FETCH_STATES)[number];
export const SAVESPHERE_BOOKMARK_ARCHIVE_STATES = ['none', 'pending', 'done', 'failed', 'refused'] as const;
export type SaveSphereBookmarkArchiveState = (typeof SAVESPHERE_BOOKMARK_ARCHIVE_STATES)[number];

/** Captured text, in characters (PD-184: 256 KiB). A character can take up to four UTF-8 bytes, so the Hub also enforces 256 KiB of BYTES after parsing. */
export const SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH = 256 * 1024;
export const SAVESPHERE_CAPTURE_FILES_MAX = 50;
export const SAVESPHERE_CAPTURE_KEY_PATTERN = '^[A-Za-z0-9_-]{8,128}$';
/** A watched-folder capture's version key (PD-185, PD-194): 64 lowercase hex characters, the SHA-256 the desktop derives from the device id and the normalized absolute path. */
export const SAVESPHERE_CAPTURE_VERSION_KEY_PATTERN = '^[0-9a-f]{64}$';

const strEnum = <T extends string>(values: readonly T[]) => Type.Unsafe<T>({ type: 'string', enum: [...values] });
const Id = Type.String({ pattern: SAVESPHERE_ID_PATTERN });
const Instant = Type.String({ minLength: 1, maxLength: 40 });
const NullableInstant = Type.Union([Instant, Type.Null()]);
const Sha256 = Type.String({ pattern: '^[0-9a-f]{64}$' });
const UploadId = Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' });
const Key = Type.String({ pattern: SAVESPHERE_CAPTURE_KEY_PATTERN });
const Url = Type.String({ minLength: 1, maxLength: 8192 });

/** The origin of a capture. Content, never audited: every field is optional text. */
export const SaveSphereCaptureSource = Type.Object(
  {
    deviceId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    account: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    url: Type.Optional(Url),
    sourceId: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  },
  { additionalProperties: false },
);
export type SaveSphereCaptureSource = Static<typeof SaveSphereCaptureSource>;

/**
 * One capture from any channel. `idempotencyKey` is a client's UUIDv7 kept across retries, or the SHA-256 hex of `channel:sourceId` for a server-side channel. `files` are
 * COMPLETED resumable-upload ids of the sending principal (their names and media types come from the upload session). `text` becomes a document on the Hub. Whether an
 * envelope carries anything at all, the URL's scheme and the dedupe rules are the service's decisions, not the schema's.
 */
export const SaveSphereCaptureEnvelope = Type.Object(
  {
    idempotencyKey: Key,
    channel: strEnum(SAVESPHERE_CAPTURE_CHANNELS),
    source: Type.Optional(SaveSphereCaptureSource),
    /** When the capture was made on the client (ISO-8601 UTC); defaults to the Hub's clock. */
    clientAt: Type.Optional(Instant),
    title: Type.Optional(Type.String({ maxLength: 300 })),
    text: Type.Optional(Type.String({ maxLength: SAVESPHERE_CAPTURE_TEXT_MAX_LENGTH })),
    url: Type.Optional(Url),
    files: Type.Optional(Type.Array(UploadId, { maxItems: SAVESPHERE_CAPTURE_FILES_MAX, uniqueItems: true })),
    /** The owner's own note about the capture. */
    remark: Type.Optional(Type.String({ maxLength: 4000 })),
    /**
     * "Same item, new version" (PD-185, PD-194): only the `watch-folder` channel may send it (the Hub refuses it elsewhere). A capture whose version key already names a live item of the same kind is
     * a new version of that item, not a new item and not a duplicate: a note's text becomes a forward edit of its document, a file's different bytes become its new original with the earlier one kept.
     */
    versionKey: Type.Optional(Type.String({ pattern: SAVESPHERE_CAPTURE_VERSION_KEY_PATTERN })),
  },
  { additionalProperties: false },
);
export type SaveSphereCaptureEnvelope = Static<typeof SaveSphereCaptureEnvelope>;

/** 201 for the first post of a key, 200 with `duplicate: true` for a replay of it (the first answer is returned again). */
export const SaveSphereCaptureResponse = Type.Object(
  {
    itemId: Id,
    key: Key,
    channel: strEnum(SAVESPHERE_CAPTURE_CHANNELS),
    outcome: strEnum(SAVESPHERE_CAPTURE_OUTCOMES),
    duplicate: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type SaveSphereCaptureResponse = Static<typeof SaveSphereCaptureResponse>;

/**
 * The inbox fields of an item (PD-183): `inboxAt` set means untriaged, `inboxReason` is only set with it, and `snoozedUntil` hides an item until that instant (applied when
 * the inbox is listed). `sourceMeta` is the importer and channel JSON of PD-182 (null when there is none).
 */
export const SaveSphereInboxState = Type.Object(
  {
    inboxAt: NullableInstant,
    inboxReason: Type.Union([strEnum(SAVESPHERE_INBOX_REASONS), Type.Null()]),
    snoozedUntil: NullableInstant,
    sourceMeta: Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
  },
  { additionalProperties: false },
);
export type SaveSphereInboxState = Static<typeof SaveSphereInboxState>;

/** The URL fields of a `bookmark` item (PD-182), as the Hub keeps them in `bookmarks`. The icon and image are blob hashes the client fetches like any other blob. */
export const SaveSphereBookmark = Type.Object(
  {
    itemId: Id,
    url: Url,
    normalizedUrl: Url,
    finalUrl: Type.Union([Url, Type.Null()]),
    siteName: Type.Union([Type.String({ maxLength: 300 }), Type.Null()]),
    description: Type.Union([Type.String({ maxLength: 4000 }), Type.Null()]),
    iconSha256: Type.Union([Sha256, Type.Null()]),
    imageSha256: Type.Union([Sha256, Type.Null()]),
    fetchState: strEnum(SAVESPHERE_BOOKMARK_FETCH_STATES),
    /** One closed code, never a message or a URL. */
    fetchError: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
    fetchedAt: NullableInstant,
    archiveState: strEnum(SAVESPHERE_BOOKMARK_ARCHIVE_STATES),
    /** One closed code (`SAVESPHERE_ARCHIVE_ERROR_CODES`) while `archiveState` is `failed` or `refused`, else null (PD-191, Milestone 897). */
    archiveError: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
  },
  { additionalProperties: false },
);
export type SaveSphereBookmark = Static<typeof SaveSphereBookmark>;

/** One row of an item's capture history (PD-185): the capture that made it, and each later capture that matched it ("seen again"). */
export const SaveSphereCaptureEvent = Type.Object(
  {
    id: Id,
    itemId: Id,
    kind: strEnum(SAVESPHERE_CAPTURE_EVENT_KINDS),
    channel: strEnum(SAVESPHERE_CAPTURE_CHANNELS),
    source: Type.Union([Type.String({ maxLength: 2048 }), Type.Null()]),
    deviceId: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
    clientAt: NullableInstant,
    at: Instant,
  },
  { additionalProperties: false },
);
export type SaveSphereCaptureEvent = Static<typeof SaveSphereCaptureEvent>;
