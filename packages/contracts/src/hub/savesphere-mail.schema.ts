import Type, { type Static } from 'typebox';
import { HUB_INGEST_PATHS } from './ingest.schema.js';
import { HUB_SAVESPHERE_PATH, SAVESPHERE_ID_PATTERN } from './savesphere-notes.schema.js';

/**
 * The mail ingest contract (32-SS3, Milestone 905 part B, PD-192): the one route the Cloudflare Email Worker posts to, the owner's sender allowlist and the owner-visible mail counters.
 *
 * Credential types, route by route:
 * - `POST /api/v1/ingest/mail`                            an INGEST TOKEN holding `ingest:mail` ONLY (a capture or upload token is 403; an `ingest:mail` token is 403 on every other ingest
 *                                                         route). The body is the raw `message/rfc822` bytes (the route's own content-type parser and its own 25 MiB limit; every other route
 *                                                         keeps 64 KiB). Authentication happens BEFORE the body is read.
 * - `GET  /api/v1/savesphere/settings/mail-allowlist`     the OWNER (cookie or bearer).
 * - `PUT  /api/v1/savesphere/settings/mail-allowlist`     the OWNER plus step-up; REPLACES the list (audited `savesphere.mail-settings-updated`, counts only).
 * - `GET  /api/v1/savesphere/settings/mail`               the OWNER: the allowlist size and the counters (the owner-visible record of dropped and unparseable mail, never an address or a body).
 *
 * The Worker sends four headers: `x-dude-envelope-from`, `x-dude-envelope-to` (informational: the envelope is not an identity), `x-dude-raw-size` (the byte count of the body; a mismatch is a 400,
 * the integrity check) and `x-dude-cf-auth`, the Worker's NORMALISED verdict on Cloudflare's own `Authentication-Results` (`MAIL_CF_AUTH_VERDICTS`). The Hub trusts that header ONLY on this route
 * (because the request carries an `ingest:mail` token); it never parses `Authentication-Results` out of the message and ignores the header on every other channel.
 *
 * Answers: 201 `accepted` (a new message captured), 200 `accepted` with `duplicate: true` (a replay of the same Message-ID, nothing added), and 200 `dropped` with a closed reason (`MAIL_DROP_REASONS`)
 * for mail the Hub declines to keep: a drop is a 2xx so the Worker never bounces (no backscatter). 5xx means a TRANSIENT Hub failure (the Worker throws and the sender retries); 413 is only for a body
 * over 25 MiB; 429 carries `Retry-After`.
 */
export const HUB_INGEST_MAIL_PATH = HUB_INGEST_PATHS.mail;
export const HUB_SAVESPHERE_MAIL_ALLOWLIST_PATH = `${HUB_SAVESPHERE_PATH}/settings/mail-allowlist`;
export const HUB_SAVESPHERE_MAIL_SETTINGS_PATH = `${HUB_SAVESPHERE_PATH}/settings/mail`;
/** The `settings` keys (`savesphere.db`, kept in backups) of the allowlist and the counters. */
export const SAVESPHERE_MAIL_ALLOWLIST_KEY = 'capture.mail-allowlist';
export const SAVESPHERE_MAIL_STATS_KEY = 'capture.mail-stats';

export const MAIL_INGEST_CONTENT_TYPE = 'message/rfc822';
/** Cloudflare Email Routing's own maximum, and the Hub's input cap for one message (PD-192). */
export const MAIL_INGEST_MAX_BYTES = 25 * 1024 * 1024;

export const MAIL_INGEST_HEADERS = {
  envelopeFrom: 'x-dude-envelope-from',
  envelopeTo: 'x-dude-envelope-to',
  rawSize: 'x-dude-raw-size',
  cfAuth: 'x-dude-cf-auth',
} as const;

/** What the Worker may report about Cloudflare's `Authentication-Results` (its own normalised words; anything else it cannot read is `unavailable`). Only `dmarc=pass` authenticates a sender. */
export const MAIL_CF_AUTH_VERDICTS = ['dmarc=pass', 'dmarc=fail', 'dmarc=none', 'unavailable'] as const;
export type MailCfAuthVerdict = (typeof MAIL_CF_AUTH_VERDICTS)[number];
export const isMailCfAuthVerdict = (value: unknown): value is MailCfAuthVerdict => typeof value === 'string' && (MAIL_CF_AUTH_VERDICTS as readonly string[]).includes(value);

/** Why the Hub declined a message (closed; never an address, a subject or a body). */
export const MAIL_DROP_REASONS = ['unauthenticated', 'sender-not-allowed', 'unparseable', 'too-large', 'no-sender'] as const;
export type MailDropReason = (typeof MAIL_DROP_REASONS)[number];

const strEnum = <T extends string>(values: readonly T[]) => Type.Unsafe<T>({ type: 'string', enum: [...values] });

/** The Worker's headers as one schema: the route checks them with it AFTER authentication (a bad header never answers before the credential is known). */
export const MailIngestHeaders = Type.Object(
  {
    [MAIL_INGEST_HEADERS.envelopeFrom]: Type.Optional(Type.String({ maxLength: 998 })),
    [MAIL_INGEST_HEADERS.envelopeTo]: Type.Optional(Type.String({ maxLength: 998 })),
    [MAIL_INGEST_HEADERS.rawSize]: Type.String({ pattern: '^[0-9]{1,9}$' }),
    [MAIL_INGEST_HEADERS.cfAuth]: strEnum(MAIL_CF_AUTH_VERDICTS),
  },
);
export type MailIngestHeaders = Static<typeof MailIngestHeaders>;

export const MailIngestResponse = Type.Object(
  {
    result: strEnum(['accepted', 'dropped'] as const),
    /** The closed reason of a drop; null when accepted. */
    reason: Type.Union([strEnum(MAIL_DROP_REASONS), Type.Null()]),
    /** True when the message (its Message-ID) was already in a note: nothing was added. */
    duplicate: Type.Boolean(),
    /** The note the message is in; null for a drop. */
    itemId: Type.Union([Type.String({ pattern: SAVESPHERE_ID_PATTERN }), Type.Null()]),
  },
  { additionalProperties: false },
);
export type MailIngestResponse = Static<typeof MailIngestResponse>;

// ---- The sender allowlist ------------------------------------------------------------------------------------------------------------------------

export const MAIL_ALLOWLIST_MAX = 200;
export const MAIL_ALLOWLIST_ENTRY_MAX_LENGTH = 254;

const DOMAIN = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+';
/** RFC 5322 atext without `*`, so a wildcard can never be read as an address. */
const LOCAL = "[a-z0-9!#$%&'+/=?^_`{|}~.-]{1,64}";
const ADDRESS_PATTERN = new RegExp(`^${LOCAL}@${DOMAIN}$`);
const DOMAIN_ENTRY_PATTERN = new RegExp(`^@${DOMAIN}$`);

/**
 * Normalises one allowlist entry or sender address: trimmed, lower case. An exact address (`alice@example.com`) or a whole domain (`@example.com`, never its subdomains) is returned;
 * anything else (a wildcard, a display name, an internationalised name that is not in its `xn--` form, a bare word) is `null`.
 */
export function normalizeMailAllowlistEntry(value: string): string | null {
  const entry = value.trim().toLowerCase();
  if (entry.length === 0 || entry.length > MAIL_ALLOWLIST_ENTRY_MAX_LENGTH) return null;
  return ADDRESS_PATTERN.test(entry) || DOMAIN_ENTRY_PATTERN.test(entry) ? entry : null;
}

/** A sender address as the allowlist compares it: lower case, a well-formed exact address, or `null`. */
export function normalizeMailAddress(value: string): string | null {
  const entry = normalizeMailAllowlistEntry(value);
  return entry === null || entry.startsWith('@') ? null : entry;
}

const Entry = Type.String({ minLength: 1, maxLength: MAIL_ALLOWLIST_ENTRY_MAX_LENGTH });

/** The list as stored: sorted, normalised, no duplicates. */
export const MailAllowlistResponse = Type.Object(
  { entries: Type.Array(Entry, { maxItems: MAIL_ALLOWLIST_MAX }), updatedAt: Type.Union([Type.String({ maxLength: 40 }), Type.Null()]) },
  { additionalProperties: false },
);
export type MailAllowlistResponse = Static<typeof MailAllowlistResponse>;

/** The replacement list. Entries are normalised by the Hub (case, spaces); an entry that is neither an exact address nor an `@domain` is a 400 and nothing changes. At most 200. */
export const MailAllowlistUpdateRequest = Type.Object({ entries: Type.Array(Entry, { maxItems: MAIL_ALLOWLIST_MAX }) }, { additionalProperties: false });
export type MailAllowlistUpdateRequest = Static<typeof MailAllowlistUpdateRequest>;

const Count = Type.Integer({ minimum: 0 });

/**
 * The owner-visible record of mail (counts only: never an address, a subject or a body). `unparseable` is the number of messages the parser rejected (also in `dropped.unparseable`);
 * `lastReceivedAt` is the last message the route handled, accepted or dropped.
 */
export const MailSettingsResponse = Type.Object(
  {
    allowlistSize: Count,
    accepted: Count,
    duplicates: Count,
    dropped: Type.Object(Object.fromEntries(MAIL_DROP_REASONS.map((reason) => [reason, Count])) as Record<MailDropReason, typeof Count>, { additionalProperties: false }),
    unparseable: Count,
    lastReceivedAt: Type.Union([Type.String({ maxLength: 40 }), Type.Null()]),
    lastAcceptedAt: Type.Union([Type.String({ maxLength: 40 }), Type.Null()]),
  },
  { additionalProperties: false },
);
export type MailSettingsResponse = Static<typeof MailSettingsResponse>;
