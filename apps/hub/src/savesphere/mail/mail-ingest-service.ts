import { MAIL_ALLOWLIST_MAX, MAIL_DROP_REASONS, MAIL_INGEST_MAX_BYTES, SAVESPHERE_MAIL_ALLOWLIST_KEY, SAVESPHERE_MAIL_STATS_KEY, normalizeMailAddress, normalizeMailAllowlistEntry } from '@dude-devtools/contracts/hub';
import type { MailAllowlistResponse, MailCfAuthVerdict, MailDropReason, MailSettingsResponse } from '@dude-devtools/contracts/hub';
import { SaveSphereError, auditEvent, commit, iso } from '../context.js';
import type { SaveSphereActor, SaveSphereContext } from '../context.js';
import { decideSender, isSenderAllowed, notVerifiedDkim } from './mail-auth.js';
import type { DkimVerifier } from './mail-auth.js';
import type { MailParser } from './mail-parser.js';
import type { MailCaptureService } from './mail-capture-service.js';

/**
 * The mail ingest service (32-SS3, Milestone 905 part B, PD-192): what `POST /api/v1/ingest/mail` calls. It decides whether a message the Email Worker forwarded is KEPT, and hands the kept ones to the
 * ONE `MailCaptureService`.
 *
 * Order, cheapest first: (1) an EMPTY sender allowlist drops everything before a worker is started (fail closed, and the parser is the expensive step); (2) the message is parsed in the worker
 * pool (`createMailParser`: a message the parser rejects is a drop, `unparseable` or `too-large`; a failure of the PROCESS is a transient error the route answers 5xx so the sender retries);
 * (3) the sender decision (`mail-auth.ts`: From address, authentication by the Hub's DKIM or the Worker's `dmarc=pass`, then the allowlist); (4) capture. The Message-ID is the dedupe key: a
 * replay answers `duplicate: true` and adds nothing.
 *
 * **Counting and audit.** Every message the route handled moves one counter in the `settings` table (`capture.mail-stats`, in a backup) in the SAME transaction as its audit row
 * (`savesphere.mail-received` or `savesphere.mail-dropped`): the owner-visible record of what was dropped and why. Rows and counters carry closed reason codes, sizes and ids only; never a
 * sender, a recipient, a subject or a body.
 *
 * **Allowlist.** `capture.mail-allowlist` is a JSON array of at most 200 normalised entries (exact addresses and `@domain`); `setAllowlist` REPLACES it and audits `savesphere.mail-settings-updated`
 * with counts only.
 */
export interface MailIngestInput {
  raw: Uint8Array;
  /** The Worker's normalised verdict (`x-dude-cf-auth`); trusted only because the route authenticated an `ingest:mail` token. */
  cfAuth: MailCfAuthVerdict;
  /** The envelope recipient the Worker saw (informational; stored as the capture's account when it is a well-formed address). */
  envelopeTo?: string | undefined;
  /** The `ingest:mail` token id: the actor of the rows. */
  tokenId: string;
}

export type MailIngestOutcome =
  | { result: 'accepted'; itemId: string; duplicate: boolean }
  | { result: 'dropped'; reason: MailDropReason };

/** A failure of the Hub itself (the parser process, a missing service), never of the message: the route answers 5xx and the Worker retries. */
export class MailTransientError extends Error {
  constructor(readonly code: 'unavailable' | 'parser-failed' | 'dkim-unavailable') {
    super(code === 'unavailable' ? 'Mail ingest is not set up on this Hub.' : 'The Hub could not process the message right now.');
    this.name = 'MailTransientError';
  }
}

export interface MailIngestService {
  ingest(input: MailIngestInput): Promise<MailIngestOutcome>;
  getAllowlist(): MailAllowlistResponse;
  /** Replaces the list. Entries are normalised and de-duplicated; `invalid` (nothing changes) for an entry that is neither an exact address nor an `@domain`, or more than 200. */
  setAllowlist(entries: readonly string[], actor: SaveSphereActor): MailAllowlistResponse;
  getSettings(): MailSettingsResponse;
}

export interface MailIngestServiceDeps {
  capture: Pick<MailCaptureService, 'capture'>;
  /** The worker-pool parser; without it `ingest` answers a transient `unavailable` (the settings still work). */
  parse?: MailParser | undefined;
  /** The Hub's own DKIM check (Milestone 906: `createDkimVerifier`, wired by `run`); default: nothing is verified, so only the Worker's verdict authenticates. */
  dkim?: DkimVerifier | undefined;
}

interface Stats {
  accepted: number;
  duplicates: number;
  dropped: Record<MailDropReason, number>;
  lastReceivedAt: string | null;
  lastAcceptedAt: string | null;
}

const emptyDropped = (): Record<MailDropReason, number> => Object.fromEntries(MAIL_DROP_REASONS.map((reason) => [reason, 0])) as Record<MailDropReason, number>;
const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0);
const instant = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 && value.length <= 40 ? value : null);

export function createMailIngestService(ctx: SaveSphereContext, deps: MailIngestServiceDeps): MailIngestService {
  const { db } = ctx;
  const dkim = deps.dkim ?? notVerifiedDkim;

  function readList(): { entries: string[]; updatedAt: string | null } {
    const row = db.prepare('SELECT value, updated_at FROM settings WHERE key = ?').get(SAVESPHERE_MAIL_ALLOWLIST_KEY) as { value: string; updated_at: string } | undefined;
    if (row === undefined) return { entries: [], updatedAt: null };
    try {
      const parsed: unknown = JSON.parse(row.value);
      // Whatever else is stored (never written by this code) is dropped, so the list can only ever hold well-formed entries.
      const entries = Array.isArray(parsed)
        ? [...new Set(parsed.filter((entry): entry is string => typeof entry === 'string').map((entry) => normalizeMailAllowlistEntry(entry)).filter((entry): entry is string => entry !== null))].sort()
        : [];
      return { entries: entries.slice(0, MAIL_ALLOWLIST_MAX), updatedAt: row.updated_at };
    } catch {
      return { entries: [], updatedAt: row.updated_at };
    }
  }

  function readStats(): Stats {
    const stats: Stats = { accepted: 0, duplicates: 0, dropped: emptyDropped(), lastReceivedAt: null, lastAcceptedAt: null };
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SAVESPHERE_MAIL_STATS_KEY) as { value: string } | undefined;
    if (row === undefined) return stats;
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>;
      const dropped = (typeof parsed['dropped'] === 'object' && parsed['dropped'] !== null ? parsed['dropped'] : {}) as Record<string, unknown>;
      for (const reason of MAIL_DROP_REASONS) stats.dropped[reason] = count(dropped[reason]);
      stats.accepted = count(parsed['accepted']);
      stats.duplicates = count(parsed['duplicates']);
      stats.lastReceivedAt = instant(parsed['lastReceivedAt']);
      stats.lastAcceptedAt = instant(parsed['lastAcceptedAt']);
    } catch { /* a corrupt value counts from zero */ }
    return stats;
  }

  const writeStats = (stats: Stats, at: string): void => {
    db.prepare('INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(SAVESPHERE_MAIL_STATS_KEY, JSON.stringify(stats), at);
  };

  const actorOf = (tokenId: string): SaveSphereActor => ({ kind: 'system', id: tokenId });

  /** One counter and one audit row, together. Recording never changes the answer. */
  function recordDrop(input: MailIngestInput, reason: MailDropReason): MailIngestOutcome {
    try {
      commit(ctx, () => {
        const at = ctx.now();
        const stats = readStats();
        stats.dropped[reason] += 1;
        stats.lastReceivedAt = iso(at);
        writeStats(stats, iso(at));
        auditEvent(ctx, {
          event: 'savesphere.mail-dropped', outcome: 'denied', actor: actorOf(input.tokenId), at, dedupeKey: `mail.dropped:${ctx.newId()}`,
          detail: { reason, bytes: input.raw.byteLength, cfAuth: input.cfAuth },
        });
      });
    } catch { /* counting a drop never turns it into a failure */ }
    return { result: 'dropped', reason };
  }

  function recordAccepted(input: MailIngestInput, itemId: string, duplicate: boolean, by: 'dkim' | 'worker-dmarc', thread: string, skipped: number): void {
    try {
      commit(ctx, () => {
        const at = ctx.now();
        const stats = readStats();
        if (duplicate) stats.duplicates += 1; else stats.accepted += 1;
        stats.lastReceivedAt = iso(at);
        if (!duplicate) stats.lastAcceptedAt = iso(at);
        writeStats(stats, iso(at));
        auditEvent(ctx, {
          event: 'savesphere.mail-received', actor: actorOf(input.tokenId), at, dedupeKey: `mail.received:${ctx.newId()}`,
          detail: { itemId, by, thread, duplicate, bytes: input.raw.byteLength, skipped },
        });
      });
    } catch { /* the capture is committed; a counter that missed is not worth a retry */ }
  }

  async function ingest(input: MailIngestInput): Promise<MailIngestOutcome> {
    if (deps.parse === undefined) throw new MailTransientError('unavailable');
    if (input.raw.byteLength > MAIL_INGEST_MAX_BYTES) return recordDrop(input, 'too-large');

    // Fail closed before the expensive step: with nobody on the list nothing can be accepted.
    const allowlist = readList().entries;
    if (allowlist.length === 0) return recordDrop(input, 'sender-not-allowed');

    const parsed = await deps.parse(input.raw);
    if (!parsed.ok) {
      if (parsed.retryable) throw new MailTransientError('parser-failed');
      return recordDrop(input, parsed.reason === 'too-large' ? 'too-large' : 'unparseable');
    }
    const mail = parsed.mail;

    // The Worker's `dmarc=pass` already authenticates (the two legs are an OR), so the Hub's own DKIM check (a DNS lookup and a child process of about 170 MB) runs only when it is needed.
    let verdict: Awaited<ReturnType<DkimVerifier['verify']>>;
    if (input.cfAuth === 'dmarc=pass') verdict = { status: 'not-verified' };
    else try { verdict = mail.from === null ? { status: 'none' } : await dkim.verify(input.raw); } catch { verdict = { status: 'temperror' }; }
    const decision = decideSender({ from: mail.from?.address ?? null, dkim: verdict, cfAuth: input.cfAuth, allowlist });
    if (!decision.accepted) {
      // A DNS failure is transient and nothing else authenticated the sender: answer 5xx so the Worker retries, but only for a sender the owner listed (retrying anyone else gains nothing).
      if (decision.reason === 'unauthenticated' && verdict.status === 'temperror' && mail.from !== null && isSenderAllowed(allowlist, normalizeMailAddress(mail.from.address) ?? '')) throw new MailTransientError('dkim-unavailable');
      return recordDrop(input, decision.reason);
    }

    const account = input.envelopeTo === undefined ? null : normalizeMailAddress(input.envelopeTo.replace(/^<|>$/g, ''));
    try {
      const outcome = await deps.capture.capture({
        parsed: mail, raw: input.raw, channel: 'mail-forward', actor: actorOf(input.tokenId), ...(account === null ? {} : { account }),
      });
      const duplicate = outcome.replay || outcome.thread === 'seen-again';
      recordAccepted(input, outcome.result.itemId, duplicate, decision.by, outcome.thread, outcome.skipped);
      return { result: 'accepted', itemId: outcome.result.itemId, duplicate };
    } catch (error) {
      // A message the note cannot hold, or a service refusal about the message itself, is a drop; anything else is the Hub's own failure (a 5xx, so the sender retries).
      if (error instanceof SaveSphereError && (error.code === 'limit-exceeded' || error.code === 'invalid')) return recordDrop(input, error.code === 'limit-exceeded' ? 'too-large' : 'unparseable');
      throw error;
    }
  }

  return {
    ingest,
    getAllowlist: () => readList(),
    setAllowlist(entries, actor) {
      if (entries.length > MAIL_ALLOWLIST_MAX) throw new SaveSphereError('limit-exceeded', `The allowlist holds at most ${MAIL_ALLOWLIST_MAX} entries.`);
      const normalised: string[] = [];
      for (const entry of entries) {
        const value = typeof entry === 'string' ? normalizeMailAllowlistEntry(entry) : null;
        if (value === null) throw new SaveSphereError('invalid', 'Each entry must be an exact address (alice@example.com) or a whole domain (@example.com).');
        normalised.push(value);
      }
      const next = [...new Set(normalised)].sort();
      return commit(ctx, () => {
        const at = ctx.now();
        const before = new Set(readList().entries);
        const added = next.filter((entry) => !before.has(entry)).length;
        const removed = [...before].filter((entry) => !next.includes(entry)).length;
        db.prepare('INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
          .run(SAVESPHERE_MAIL_ALLOWLIST_KEY, JSON.stringify(next), iso(at));
        auditEvent(ctx, {
          event: 'savesphere.mail-settings-updated', actor, at, dedupeKey: `mail.settings:${ctx.newId()}`,
          detail: { setting: 'mail-allowlist', count: next.length, added, removed },
        });
        return { entries: next, updatedAt: iso(at) };
      });
    },
    getSettings() {
      const stats = readStats();
      return {
        allowlistSize: readList().entries.length, accepted: stats.accepted, duplicates: stats.duplicates, dropped: stats.dropped, unparseable: stats.dropped.unparseable,
        lastReceivedAt: stats.lastReceivedAt, lastAcceptedAt: stats.lastAcceptedAt,
      };
    },
  };
}
