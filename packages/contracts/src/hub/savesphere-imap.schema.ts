import Type, { type Static } from 'typebox';
import { HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH } from './savesphere-gmail.schema.js';
import { SAVESPHERE_ID_PATTERN } from './savesphere-notes.schema.js';

/**
 * The IMAP mail connector (32-SS3, Milestone 909, PD-192): the owner gives the Hub a mailbox's host, port, TLS mode, user name and an APP PASSWORD, and the Hub polls ONE folder (default `INBOX`) every five
 * minutes into the mail pipeline of Milestone 905 (channel `imap`). The Hub NEVER writes to the mailbox: the folder is opened with `EXAMINE` (read-only) and messages are read with `BODY.PEEK`, so no flag
 * (not even `\Seen`) is set and nothing is deleted or moved; the client wrapper has no mutating verb.
 *
 * Credential types, route by route (every route here is the OWNER, cookie with CSRF or bearer; "step-up" means a recent password confirmation as well; a device or ingest token is refused). The paths sit
 * under the mail connections of the Gmail connector, in their own `imap` namespace:
 * - `GET    /api/v1/savesphere/mail/connections/imap`                    the connections and the limits.
 * - `POST   /api/v1/savesphere/mail/connections/imap`                    step-up. Accepts the password ONCE, tests the login and the folder BEFORE anything is stored, then stores the password in the
 *                                                                        machine-bound secret store and records the connection. The same account again replaces the stored password and settings.
 * - `GET    /api/v1/savesphere/mail/connections/imap/:id/folders`        read-only: the folders of the mailbox (a short login), so the owner can pick one.
 * - `POST   /api/v1/savesphere/mail/connections/imap/:id/folder`         step-up. Tests and changes the watched folder; the next poll starts again for it.
 * - `POST   /api/v1/savesphere/mail/connections/imap/:id/enabled`        pause or resume polling.
 * - `POST   /api/v1/savesphere/mail/connections/imap/:id/poll`           "Poll now": one bounded run of the same code the five-minute job runs.
 * - `DELETE /api/v1/savesphere/mail/connections/imap/:id`                step-up. Deletes the stored password; everything captured stays.
 *
 * Everything the Hub says about a connection is a closed word, a count or something the owner typed (`host`, `port`, `folder`); the user name is shown MASKED (`usernameHint`) and the password never
 * appears in any answer, audit row, log line or queue payload. Server text is never kept: failures are the closed `IMAP_CONNECTION_ERRORS`.
 */
export const HUB_SAVESPHERE_IMAP_CONNECTIONS_PATH = `${HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH}/imap`;
export const saveSphereImapConnectionPath = (id: string): string => `${HUB_SAVESPHERE_IMAP_CONNECTIONS_PATH}/${encodeURIComponent(id)}`;

/** `tls` is implicit TLS (usually port 993); `starttls` upgrades a plain connection before the login (usually port 143). There is no plain-text mode on the wire. */
export const IMAP_SECURITIES = ['tls', 'starttls'] as const;
export type ImapSecurity = (typeof IMAP_SECURITIES)[number];
/** How often the Hub polls each enabled connection. */
export const IMAP_POLL_INTERVAL_MINUTES = 5;
/** IMAP connections at most. */
export const IMAP_CONNECTIONS_MAX = 5;
export const IMAP_DEFAULT_FOLDER = 'INBOX';
export const IMAP_FOLDERS_MAX = 200;

export const IMAP_CONNECTION_STATES = ['never-polled', 'ok', 'partial', 'backoff', 'error'] as const;
export type ImapConnectionState = (typeof IMAP_CONNECTION_STATES)[number];

/**
 * Why a connection is not working (closed). `auth-failed`: the server refused the login (a wrong or revoked app password, or no password stored after a restore): enter it again. `tls-failed`: the
 * certificate did not verify, the name did not match, or STARTTLS was not offered. `host-unreachable`: the name did not resolve, nothing answered, or the address is one the Hub never connects to.
 * `folder-not-found`: the watched folder is gone. `rate-limited` and `unavailable`: the server said slow down, or timed out or closed the connection. `secret-unreadable`: the stored password could not be
 * read. The server's own text is never kept.
 */
export const IMAP_CONNECTION_ERRORS = ['auth-failed', 'tls-failed', 'host-unreachable', 'folder-not-found', 'rate-limited', 'unavailable', 'secret-unreadable', 'internal'] as const;
export type ImapConnectionError = (typeof IMAP_CONNECTION_ERRORS)[number];

/** `initial` is the first walk of a folder, `resync` a bounded re-scan after the server changed the folder's UIDVALIDITY. */
export const IMAP_POLL_MODES = ['initial', 'incremental', 'resync'] as const;
export type ImapPollMode = (typeof IMAP_POLL_MODES)[number];
export const IMAP_POLL_OUTCOMES = ['ok', 'partial', 'backoff', 'error', 'busy', 'disabled'] as const;
export type ImapPollOutcome = (typeof IMAP_POLL_OUTCOMES)[number];

const strEnum = <T extends string>(values: readonly T[]) => Type.Unsafe<T>({ type: 'string', enum: [...values] });

export const ImapPollCounts = Type.Object(
  {
    mode: strEnum(IMAP_POLL_MODES),
    /** Messages added to the library (a new note, or a section added to the thread's note). */
    captured: Type.Integer({ minimum: 0 }),
    /** Messages the library already held (a replay or the same Message-ID): nothing was added. */
    duplicates: Type.Integer({ minimum: 0 }),
    /** Messages left out on purpose: over the 25 MiB cap, refused by the parser, or gone before they could be read. */
    skipped: Type.Integer({ minimum: 0 }),
    failed: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type ImapPollCounts = Static<typeof ImapPollCounts>;

const Instant = Type.Union([Type.String({ minLength: 1, maxLength: 40 }), Type.Null()]);

export const ImapConnection = Type.Object(
  {
    id: Type.String({ pattern: SAVESPHERE_ID_PATTERN }),
    provider: Type.Literal('imap'),
    host: Type.String({ minLength: 1, maxLength: 253 }),
    port: Type.Integer({ minimum: 1, maximum: 65535 }),
    security: strEnum(IMAP_SECURITIES),
    /** The user name with all but its first character masked (`a***`, `a***@example.com`); the Hub keeps only a hash of the account for matching. */
    usernameHint: Type.String({ minLength: 1, maxLength: 320 }),
    folder: Type.String({ minLength: 1, maxLength: 512 }),
    /** True when the owner chose to accept a certificate that does not verify (a self-signed LAN server). Off by default. */
    allowSelfSigned: Type.Boolean(),
    enabled: Type.Boolean(),
    state: strEnum(IMAP_CONNECTION_STATES),
    lastError: Type.Union([strEnum(IMAP_CONNECTION_ERRORS), Type.Null()]),
    lastPolledAt: Instant,
    lastSucceededAt: Instant,
    nextPollAt: Instant,
    linkedAt: Type.String({ minLength: 1, maxLength: 40 }),
    lastCounts: Type.Union([ImapPollCounts, Type.Null()]),
  },
  { additionalProperties: false },
);
export type ImapConnection = Static<typeof ImapConnection>;

export const ImapConnectionsResponse = Type.Object(
  {
    connections: Type.Array(ImapConnection, { maxItems: IMAP_CONNECTIONS_MAX }),
    defaultFolder: Type.String({ minLength: 1, maxLength: 64 }),
    pollIntervalMinutes: Type.Integer({ minimum: 1 }),
    maxConnections: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);
export type ImapConnectionsResponse = Static<typeof ImapConnectionsResponse>;

/** A host name or an IP literal: letters, digits, dots and hyphens, or the characters of an IPv6 address. No scheme, no port, no path. */
export const IMAP_HOST_PATTERN = String.raw`^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|[0-9A-Fa-f:.]{2,45})$`;
/** No control characters. Folder names may be any other Unicode text (IMAP folders are UTF-7 on the wire; the client decodes them). */
export const IMAP_TEXT_PATTERN = String.raw`^[^\x00-\x1f\x7f]+$`;
const Host = Type.String({ minLength: 1, maxLength: 253, pattern: IMAP_HOST_PATTERN });
const Folder = Type.String({ minLength: 1, maxLength: 512, pattern: IMAP_TEXT_PATTERN });

/**
 * Creates (or, for the same host, port and user name, re-links) a connection. `password` is the app password: it travels in this one request, is tested against the server, and is stored only in the secret
 * store. `folder` defaults to `INBOX`; `includeExisting` says whether the first poll captures what the folder already holds (default: yes, except for `INBOX`, where the first poll starts from now).
 * `allowSelfSigned` accepts a certificate that does not verify, for a server on the owner's own network; it is off by default and recorded (as a yes/no) in the audit row.
 */
export const ImapCreateRequest = Type.Object(
  {
    host: Host,
    port: Type.Integer({ minimum: 1, maximum: 65535 }),
    security: strEnum(IMAP_SECURITIES),
    username: Type.String({ minLength: 1, maxLength: 256, pattern: IMAP_TEXT_PATTERN }),
    password: Type.String({ minLength: 1, maxLength: 512, pattern: IMAP_TEXT_PATTERN }),
    folder: Type.Optional(Folder),
    includeExisting: Type.Optional(Type.Boolean()),
    allowSelfSigned: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type ImapCreateRequest = Static<typeof ImapCreateRequest>;

export const ImapConnectionParams = Type.Object({ id: Type.String({ pattern: SAVESPHERE_ID_PATTERN }) });

export const ImapSetFolderRequest = Type.Object({ folder: Folder, includeExisting: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
export type ImapSetFolderRequest = Static<typeof ImapSetFolderRequest>;

export const ImapEnabledRequest = Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false });
export type ImapEnabledRequest = Static<typeof ImapEnabledRequest>;

export const ImapFolder = Type.Object(
  {
    /** The folder's path as the server names it (what `folder` takes). */
    path: Type.String({ minLength: 1, maxLength: 512 }),
    name: Type.String({ minLength: 1, maxLength: 256 }),
    /** The RFC 6154 role (`\Inbox` is not one; `\Sent`, `\Trash`, `\Junk`, `\Archive`, `\Drafts`, `\All`, `\Flagged`), or null. */
    specialUse: Type.Union([Type.String({ minLength: 1, maxLength: 32 }), Type.Null()]),
  },
  { additionalProperties: false },
);
export type ImapFolder = Static<typeof ImapFolder>;

export const ImapFoldersResponse = Type.Object(
  {
    folders: Type.Array(ImapFolder, { maxItems: IMAP_FOLDERS_MAX }),
    /** True when the mailbox has more folders than were listed. */
    truncated: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type ImapFoldersResponse = Static<typeof ImapFoldersResponse>;

export const ImapConnectionPollResponse = Type.Object(
  {
    connection: ImapConnection,
    outcome: strEnum(IMAP_POLL_OUTCOMES),
    /** Null when nothing ran (`busy` or `disabled`). */
    counts: Type.Union([ImapPollCounts, Type.Null()]),
  },
  { additionalProperties: false },
);
export type ImapConnectionPollResponse = Static<typeof ImapConnectionPollResponse>;

export const ImapConnectionRemoveResponse = Type.Object({ removed: Type.Literal(true) }, { additionalProperties: false });
export type ImapConnectionRemoveResponse = Static<typeof ImapConnectionRemoveResponse>;
