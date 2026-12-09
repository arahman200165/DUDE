/**
 * The SaveSphere capture contract as portable types and constants (32-SS3, Milestone 893, PD-184, PD-185, PD-183). Pure: no logic lives here. The Hub's `CaptureService`
 * (Milestone 894) validates and applies an envelope, and `packages/contracts/src/hub/savesphere-capture.schema.ts` carries the wire schema of the same shape.
 */

/**
 * Where a capture came from (PD-184), a closed set. A client generates its own idempotency key for `quick`, `share-android`, `share-pwa`, `drop` and `bookmarklet`; a server-side
 * channel (`ingest`, `mail-forward`, `gmail`, `graph-mail`, `teams`, `imap`, `watch-folder`) derives it as the SHA-256 of `channel:sourceId`.
 */
export const CAPTURE_CHANNELS = [
  'quick', 'share-android', 'share-pwa', 'drop', 'ingest', 'mail-forward', 'gmail', 'graph-mail', 'teams', 'imap', 'watch-folder', 'bookmarklet',
] as const;
export type CaptureChannel = (typeof CAPTURE_CHANNELS)[number];

export function isCaptureChannel(value: unknown): value is CaptureChannel {
  return typeof value === 'string' && (CAPTURE_CHANNELS as readonly string[]).includes(value);
}

/** A version key (PD-185, PD-194): 64 lowercase hex characters. Only the `watch-folder` channel sends one. */
export function isCaptureVersionKey(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/** Why an item is in the inbox (PD-183), a closed set stored in `items.inbox_reason`. */
export const INBOX_REASONS = ['capture', 'duplicate', 'needs-review', 'import-report'] as const;
export type InboxReason = (typeof INBOX_REASONS)[number];

export function isInboxReason(value: unknown): value is InboxReason {
  return typeof value === 'string' && (INBOX_REASONS as readonly string[]).includes(value);
}

/**
 * What a capture receipt records (PD-184, PD-185): `created` when the key made a new item, `seen-again` when the key was new but its dedupe key matched an existing item, so no
 * item was made and the original went back to the inbox. A REPLAY of a key is not an outcome: it answers the first receipt with `duplicate: true`.
 */
export const CAPTURE_RECEIPT_OUTCOMES = ['created', 'seen-again'] as const;
export type CaptureReceiptOutcome = (typeof CAPTURE_RECEIPT_OUTCOMES)[number];

export function isCaptureReceiptOutcome(value: unknown): value is CaptureReceiptOutcome {
  return typeof value === 'string' && (CAPTURE_RECEIPT_OUTCOMES as readonly string[]).includes(value);
}

/** The kinds of `capture_events` rows (PD-185): the capture that created an item, and a later one that matched it. */
export const CAPTURE_EVENT_KINDS = ['captured', 'seen-again'] as const;
export type CaptureEventKind = (typeof CAPTURE_EVENT_KINDS)[number];

/** The fetch and archive progress of a bookmark (`bookmarks.fetch_state` and `bookmarks.archive_state`, PD-182, PD-190, PD-191). */
export const BOOKMARK_FETCH_STATES = ['pending', 'done', 'failed', 'blocked', 'skipped'] as const;
export type BookmarkFetchState = (typeof BOOKMARK_FETCH_STATES)[number];
export const BOOKMARK_ARCHIVE_STATES = ['none', 'pending', 'done', 'failed', 'refused'] as const;
export type BookmarkArchiveState = (typeof BOOKMARK_ARCHIVE_STATES)[number];

/** Who or what a capture came from. Every field is optional text; none is ever audited (PD-199). */
export interface CaptureSource {
  /** The capturing device (a registered device id, or a replica's own id). */
  deviceId?: string;
  /** The account the capture was read from (a mailbox, a chat account). */
  account?: string;
  /** The page the capture was taken from. */
  url?: string;
  /** The source's own id: a mail Message-ID, a watched file's path and hash, an importer's record id. */
  sourceId?: string;
}

/**
 * One capture from any channel (PD-184). `files` are COMPLETED resumable-upload ids of the principal that sends the envelope; their names and media types come from the upload
 * session. `text` is at most `CAPTURE_TEXT_MAX_BYTES` (UTF-8). The Hub builds the document from `text` (Android never runs Yjs, PD-173).
 */
export interface CaptureEnvelope {
  /** A client's UUIDv7, kept across retries; or the SHA-256 hex of `channel:sourceId` for a server-side channel. */
  idempotencyKey: string;
  channel: CaptureChannel;
  source?: CaptureSource;
  /** When the capture was made on the client (ISO-8601 UTC); defaults to the Hub's clock. */
  clientAt?: string;
  title?: string;
  text?: string;
  url?: string;
  files?: string[];
  /** The owner's own note about the capture. */
  remark?: string;
  /**
   * "Same item, new version" (PD-185, PD-194): the SHA-256 hex (64 lowercase characters) a watched-folder capture derives from the device id and the normalized absolute path of the file. The
   * Hub refuses it on any other channel. A key that already names a live item of the same kind makes this capture a new version of that item (a note's text becomes a forward edit of its
   * document; a file with different bytes becomes its new original and the earlier one stays as an attachment) instead of a new item or a duplicate.
   */
  versionKey?: string;
}

/** The answer of the capture routes: 201 for the first post of a key, 200 with `duplicate: true` for a replay of it. */
export interface CaptureResult {
  itemId: string;
  key: string;
  channel: CaptureChannel;
  outcome: CaptureReceiptOutcome;
  duplicate: boolean;
}
