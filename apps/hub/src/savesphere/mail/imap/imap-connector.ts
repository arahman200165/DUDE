import { createHash } from 'node:crypto';
import { deriveCaptureKey } from '@dude-devtools/savesphere';
import { IMAP_CONNECTIONS_MAX, IMAP_DEFAULT_FOLDER, IMAP_POLL_INTERVAL_MINUTES } from '@dude-devtools/contracts/hub';
import type {
  ImapConnection, ImapConnectionError, ImapConnectionPollResponse, ImapConnectionRemoveResponse, ImapConnectionsResponse, ImapCreateRequest, ImapFoldersResponse, ImapPollCounts, ImapPollMode,
  ImapPollOutcome, ImapSetFolderRequest, SaveSphereErrorReason,
} from '@dude-devtools/contracts/hub';
import { SYSTEM_ACTOR, SaveSphereError, auditEvent, commit, iso } from '../../context.js';
import type { SaveSphereActor, SaveSphereContext } from '../../context.js';
import type { MailCaptureService } from '../mail-capture-service.js';
import { MAIL_INPUT_MAX_BYTES } from '../mail-types.js';
import { IMAP_DEFAULT_TIMEOUTS, ImapClientError, openImapSession } from './imap-client.js';
import type { ImapMailboxInfo, ImapSession, ImapSessionFactory, ImapSessionParams, ImapTimeouts, ResolveAll } from './imap-client.js';
import { createImapStore, imapAccountHashOf, maskUsername } from './imap-store.js';
import type { ImapConnectionRow, ImapStore } from './imap-store.js';

/**
 * The IMAP connector (32-SS3, Milestone 909, PD-192): the owner gives the Hub a mailbox's host, port, TLS mode, user name and an APP PASSWORD, and a poll captures ONE watched folder (default `INBOX`) into the
 * mail pipeline of Milestone 905 (channel `imap`).
 *
 * **Read-only, by construction.** The session (`imap-client.ts`) has no verb that changes the mailbox: the folder is opened with `EXAMINE`, messages are read with `UID FETCH ... BODY.PEEK[]` (so not even `\Seen`
 * is set), and nothing is deleted, moved or flagged. A spec records every command the stub server receives and asserts that.
 *
 * **What a poll does.** It opens a session, `EXAMINE`s the folder and compares its UIDVALIDITY with the stored one. A CHANGED UIDVALIDITY means the old UIDs mean nothing: the poll becomes a bounded RE-SCAN
 * (mode `resync`: at most the newest `IMAP_RESCAN_MAX` UIDs), deduplicated by the capture receipt and the Message-ID. It then lists UIDs above `last_uid` in windows (`UID FETCH a:b (UID RFC822.SIZE)`), and for
 * each in ASCENDING order: skips one already captured by its receipt (no download), skips one over the 25 MiB cap from its listed size BEFORE downloading, otherwise fetches the raw source and hands it to
 * `MailCaptureService.captureRaw` (channel `imap`, source id `<account ref>:<uidvalidity>:<uid>`, account = the account ref). **`last_uid` advances only after a message was captured or deliberately skipped**,
 * one message at a time, so a poll after a crash, a restart or a Hub that was offline resumes from `last_uid` (a message captured just before a crash is skipped by its receipt, never added twice). Mail waits
 * on the server meanwhile: the Hub keeps nothing it did not capture.
 *
 * **Trust.** The owner's OWN mailbox: no sender allowlist and no DKIM apply (those exist because `save@` accepts mail from anyone). The content is still hostile: raw RFC 822 goes through the same parse worker
 * and sanitising converter as every other mail.
 *
 * **Where it connects.** The host is the owner's. A private (LAN) address is allowed, because a self-hosted Hub reading a LAN IMAP server is legitimate; creating the connection is owner-only, needs step-up and is
 * audited with the address CLASS (`public` or `private`). Link-local, cloud-metadata and the other `forbidden` classes are never connected to (`imap-client.ts`, which reuses the repository's address policy).
 * TLS verification is on; the per-connection `allowSelfSigned` is the one switch and is audited.
 *
 * **Bounds.** Per run at most `IMAP_RUN_MESSAGE_CAP` messages and `IMAP_RUN_CALL_CAP` calls, and a wall-clock deadline that closes the session; a run that hits a cap ends `partial` and the next poll continues.
 * Transient failures (`host-unreachable`, `rate-limited`, `unavailable`, `internal`) back off 5 minutes doubling to an hour, honoured by the sweep. `auth-failed` is not retried by the sweep until the owner
 * enters the password again ("Poll now" still works). **Audit and logs.** `savesphere.mail-connection-changed` and `savesphere.mail-connector-polled` (the shared events, with `provider: imap`): connection ids,
 * closed words and counts only; never the password, the user name, the host, a folder name, a UID, a subject or an address. No log line is written here, and server text is never kept.
 */
export const IMAP_RUN_MESSAGE_CAP = 50;
export const IMAP_RUN_CALL_CAP = 150;
/** UIDs one listing call covers. */
export const IMAP_WINDOW = 500;
/** After a UIDVALIDITY change, at most this many of the newest UIDs are scanned again. */
export const IMAP_RESCAN_MAX = 500;
export const IMAP_RUN_DEADLINE_MS = 10 * 60_000;
export const IMAP_BACKOFF_BASE_MS = IMAP_POLL_INTERVAL_MINUTES * 60_000;
export const IMAP_BACKOFF_MAX_MS = 60 * 60_000;

/** The app passwords (`secrets/mail-imap-store.ts`), structurally: `auth/` and `server/` never import the secret store. */
export interface ImapSecrets {
  getPassword(connectionId: string): string | null;
  putPassword(connectionId: string, password: string): void;
  deletePassword(connectionId: string): boolean;
}

export interface ImapConnectorDeps {
  /** The mail pipeline (needs its parser). Without it a poll reports `internal`. */
  mail: Pick<MailCaptureService, 'captureRaw'> | undefined;
  secrets: ImapSecrets;
  /** Records that the `savesphere.mail.imap` purpose is (not) expected, so a restore shows `needsReentry`. */
  markSecretExpected?: (expected: boolean) => void;
  caps?: Partial<{ messages: number; calls: number }>;
  /** Spec seams. */
  timeouts?: ImapTimeouts;
  runDeadlineMs?: number;
  resolveAll?: ResolveAll;
  /** An extra trusted CA (PEM) for the TLS check, spec-only. */
  ca?: string;
  openSession?: ImapSessionFactory;
}

/** A refusal the route answers with a closed reason (`SAVESPHERE_ERROR_REASONS`). */
export class ImapRefusal extends Error {
  constructor(readonly status: 400 | 409, readonly reason: SaveSphereErrorReason, message: string) {
    super(message);
    this.name = 'ImapRefusal';
  }
}

export interface ImapPollRunResult { outcome: ImapPollOutcome; counts: ImapPollCounts | null }

export interface ImapConnector {
  list(): ImapConnectionsResponse;
  /** Tests the login and the folder, THEN stores the password and the record. */
  create(input: ImapCreateRequest, actor: SaveSphereActor): Promise<ImapConnection>;
  listFolders(id: string): Promise<ImapFoldersResponse>;
  setFolder(id: string, input: ImapSetFolderRequest, actor: SaveSphereActor): Promise<ImapConnection>;
  setEnabled(id: string, enabled: boolean, actor: SaveSphereActor): ImapConnection;
  remove(id: string, actor: SaveSphereActor): Promise<ImapConnectionRemoveResponse>;
  /** "Poll now": one run of the same code the job runs. */
  pollNow(id: string, actor: SaveSphereActor): Promise<ImapConnectionPollResponse>;
  /** The scheduled sweep: every enabled connection that is due, one after another. */
  pollDue(signal?: AbortSignal): Promise<{ polled: number; attention: boolean }>;
}

/** A run ended early on purpose or on an error that decides the connection's state. */
class RunStop extends Error {
  constructor(readonly kind: 'partial' | ImapConnectionError) { super(kind); this.name = 'RunStop'; }
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const TRANSIENT: ReadonlySet<ImapConnectionError> = new Set(['host-unreachable', 'rate-limited', 'unavailable', 'internal']);
/** The sweep leaves these alone until the owner enters the password again; "Poll now" still works. */
const SWEEP_SKIPS: ReadonlySet<ImapConnectionError> = new Set(['auth-failed']);

const REFUSAL_OF: Record<ImapConnectionError, { status: 400 | 409; reason: SaveSphereErrorReason; message: string }> = {
  'auth-failed': { status: 400, reason: 'imap-auth-failed', message: 'The server refused the user name or password.' },
  'tls-failed': { status: 400, reason: 'imap-tls-failed', message: 'The secure connection could not be established: the certificate did not verify, or the server does not offer TLS.' },
  'host-unreachable': { status: 400, reason: 'imap-host-unreachable', message: 'The server could not be reached at that host and port.' },
  'folder-not-found': { status: 400, reason: 'imap-folder-not-found', message: 'The server has no such folder.' },
  'rate-limited': { status: 409, reason: 'imap-rate-limited', message: 'The server asked the Hub to slow down. Try again later.' },
  'unavailable': { status: 409, reason: 'unavailable', message: 'The server did not answer in time. Try again later.' },
  'secret-unreadable': { status: 409, reason: 'unavailable', message: 'The stored password could not be read. Enter the password again.' },
  'internal': { status: 409, reason: 'unavailable', message: 'The connection could not be tested.' },
};
const refusalOf = (kind: ImapConnectionError): ImapRefusal => { const r = REFUSAL_OF[kind]; return new ImapRefusal(r.status, r.reason, r.message); };
const kindOf = (error: unknown): ImapConnectionError => (error instanceof ImapClientError ? error.kind : 'internal');

const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
function validHost(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  if (host.includes(':')) return /^[0-9A-Fa-f:.]{2,45}$/.test(host); // an IPv6 literal (the address check parses it)
  return host.split('.').every((label) => HOST_LABEL.test(label));
}

export function createImapConnector(ctx: SaveSphereContext, deps: ImapConnectorDeps): ImapConnector {
  const { db } = ctx;
  const store: ImapStore = createImapStore(db);
  const open: ImapSessionFactory = deps.openSession ?? openImapSession;
  const timeouts = deps.timeouts ?? IMAP_DEFAULT_TIMEOUTS;
  const caps = { messages: deps.caps?.messages ?? IMAP_RUN_MESSAGE_CAP, calls: deps.caps?.calls ?? IMAP_RUN_CALL_CAP };
  const running = new Set<string>();

  const auditChange = (actor: SaveSphereActor, connection: string, change: string, extra: Record<string, string | number | boolean> = {}): void => {
    auditEvent(ctx, { event: 'savesphere.mail-connection-changed', actor, at: ctx.now(), dedupeKey: `imap.changed:${ctx.newId()}`, detail: { provider: 'imap', connection, change, ...extra } });
  };

  const viewOf = (row: ImapConnectionRow): ImapConnection => ({
    id: row.id, provider: 'imap', host: row.host, port: row.port, security: row.security, usernameHint: row.usernameHint, folder: row.folder, allowSelfSigned: row.allowSelfSigned, enabled: row.enabled, state: row.state,
    lastError: row.lastError, lastPolledAt: row.lastPollAt, lastSucceededAt: row.lastOkAt, nextPollAt: row.nextPollAt, linkedAt: row.linkedAt, lastCounts: row.lastCounts,
  });

  const need = (id: string): ImapConnectionRow => {
    const row = store.get(id);
    if (row === undefined) throw new SaveSphereError('not-found', 'That mail connection does not exist.');
    return row;
  };

  const paramsOf = (row: Pick<ImapConnectionRow, 'host' | 'port' | 'security' | 'username' | 'allowSelfSigned'>, password: string): ImapSessionParams => ({
    host: row.host, port: row.port, security: row.security, username: row.username, password, allowSelfSigned: row.allowSelfSigned, timeouts,
    ...(deps.resolveAll === undefined ? {} : { resolveAll: deps.resolveAll }), ...(deps.ca === undefined ? {} : { ca: deps.ca }),
  });

  /** Opens a session, runs `fn`, and ALWAYS closes it. Failures are `ImapClientError`s. */
  async function withSession<T>(params: ImapSessionParams, fn: (session: ImapSession) => Promise<T>): Promise<T> {
    let session: ImapSession | undefined;
    try {
      try { session = await open(params); } catch (error) { throw new ImapClientError(kindOf(error)); }
      return await fn(session);
    } finally {
      if (session !== undefined) await session.close().catch(() => undefined);
    }
  }

  /** The login, the folder and the position a connection starts from. */
  const testLogin = (params: ImapSessionParams, folder: string): Promise<{ box: ImapMailboxInfo; hostClass: ImapSession['hostClass'] }> =>
    withSession(params, async (session) => ({ box: await session.open(folder), hostClass: session.hostClass }));

  const startPosition = (box: ImapMailboxInfo, includeExisting: boolean): { uidValidity: number; lastUid: number } => ({ uidValidity: box.uidValidity, lastUid: includeExisting ? 0 : Math.max(0, box.uidNext - 1) });
  const includeExistingDefault = (folder: string): boolean => folder.toUpperCase() !== IMAP_DEFAULT_FOLDER;

  // ---- the poll -----------------------------------------------------------------------------------------------------------------------------

  interface Run {
    row: ImapConnectionRow;
    accountRef: string;
    session: ImapSession;
    budget: { messages: number; calls: number };
    counts: ImapPollCounts;
  }

  const receiptExists = (key: string): boolean => db.prepare('SELECT 1 AS x FROM capture_receipts WHERE key = ?').get(key) !== undefined;
  const spendCall = (run: Run): void => { if (run.budget.calls <= 0) throw new RunStop('partial'); run.budget.calls -= 1; };
  const patch = (run: Run, changes: Parameters<ImapStore['update']>[1]): void => {
    run.row = { ...run.row, ...changes } as ImapConnectionRow;
    store.update(run.row.id, changes, iso(ctx.now()));
  };
  const advance = (run: Run, uid: number): void => { if (uid > run.row.lastUid) patch(run, { lastUid: uid }); };

  /** One message: the receipt check (no download), the size check (before the download), the raw source, the mail pipeline. `last_uid` moves only after it was captured or deliberately skipped. */
  async function handleMessage(run: Run, uid: number, size: number | null): Promise<void> {
    const sourceId = `${run.accountRef}:${run.row.uidValidity}:${uid}`;
    if (receiptExists(deriveCaptureKey('imap', sourceId, sha256Hex))) { run.counts.duplicates += 1; advance(run, uid); return; }
    if (size !== null && size > MAIL_INPUT_MAX_BYTES) { run.counts.skipped += 1; advance(run, uid); return; }
    if (run.budget.messages <= 0) throw new RunStop('partial');
    spendCall(run);
    run.budget.messages -= 1;
    const raw = await run.session.fetchSource(uid);
    if (raw === null) { run.counts.skipped += 1; advance(run, uid); return; } // gone from the server before it could be read
    if (raw.byteLength > MAIL_INPUT_MAX_BYTES) { run.counts.skipped += 1; advance(run, uid); return; }
    if (deps.mail === undefined) throw new RunStop('internal');
    try {
      const outcome = await deps.mail.captureRaw(raw, { channel: 'imap', sourceId, account: run.accountRef, actor: SYSTEM_ACTOR });
      if (!outcome.ok) {
        // A message the parser refused is already audited and is never retried; a crashed worker is a transient failure of the Hub: stop WITHOUT advancing and try again later.
        if (outcome.retryable) throw new RunStop('unavailable');
        run.counts.skipped += 1;
      } else if (outcome.replay || outcome.thread === 'seen-again') run.counts.duplicates += 1;
      else run.counts.captured += 1;
    } catch (error) {
      if (error instanceof RunStop) throw error;
      if (error instanceof SaveSphereError && (error.code === 'limit-exceeded' || error.code === 'invalid')) run.counts.skipped += 1;
      else throw error;
    }
    advance(run, uid);
  }

  /** The folder walk: UIDs above `last_uid` in windows, ascending, resumable. */
  async function walk(run: Run, box: ImapMailboxInfo): Promise<void> {
    // A changed UIDVALIDITY makes every stored UID meaningless: re-scan a bounded tail (deduplicated by receipt and Message-ID) under the new value.
    if (run.row.uidValidity !== box.uidValidity) {
      const resync = run.row.uidValidity !== null;
      patch(run, { uidValidity: box.uidValidity, lastUid: resync ? Math.max(0, box.uidNext - 1 - IMAP_RESCAN_MAX) : run.row.lastUid, ...(resync ? { walk: 'resync' as const } : {}) });
    }
    run.counts.mode = run.row.walk as ImapPollMode;
    const end = box.uidNext - 1;
    while (run.row.lastUid < end) {
      spendCall(run);
      const from = run.row.lastUid + 1;
      const to = Math.min(end, run.row.lastUid + IMAP_WINDOW);
      const stubs = await run.session.listRange(from, to);
      for (const stub of stubs) await handleMessage(run, stub.uid, stub.size);
      // The window is finished: UIDs in it that do not exist are gone for good (a UID is never reused within a UIDVALIDITY), so the position moves to its end.
      advance(run, to);
    }
    if (run.row.walk !== 'incremental') patch(run, { walk: 'incremental' });
  }

  /** Writes the result of a run (state, counts, backoff) and the audit rows. */
  function finish(row: ImapConnectionRow, trigger: 'schedule' | 'owner', counts: ImapPollCounts, stop: 'ok' | 'partial' | ImapConnectionError, actor: SaveSphereActor): ImapPollRunResult {
    const at = ctx.now();
    const previous = store.get(row.id) ?? row;
    const ok = stop === 'ok' || stop === 'partial';
    const transient = !ok && TRANSIENT.has(stop as ImapConnectionError);
    const failures = ok ? 0 : transient ? previous.failures + 1 : previous.failures;
    const delay = ok ? null
      : transient ? Math.min(IMAP_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), IMAP_BACKOFF_MAX_MS)
        : stop === 'auth-failed' ? null : IMAP_BACKOFF_BASE_MS * 3;
    const state = ok ? (stop === 'partial' ? 'partial' as const : 'ok' as const) : transient && stop !== 'internal' ? 'backoff' as const : 'error' as const;
    const outcome: ImapPollOutcome = ok ? (stop as 'ok' | 'partial') : state === 'backoff' ? 'backoff' : 'error';
    const lastError = ok ? null : stop as ImapConnectionError;
    const total = counts.captured + counts.duplicates + counts.skipped + counts.failed;
    commit(ctx, () => {
      if (store.get(row.id) === undefined) return; // removed while the poll ran
      store.update(row.id, { state, lastError, failures, nextPollAt: delay === null ? null : iso(at + delay), lastPollAt: iso(at), ...(ok ? { lastOkAt: iso(at) } : {}), lastCounts: counts }, iso(at));
      // A run that found nothing and changed nothing is not audited (five-minute polls would fill the log); a run that did something, or whose error changed, is.
      if (total > 0 || (!ok && previous.lastError !== lastError)) {
        auditEvent(ctx, {
          event: 'savesphere.mail-connector-polled', outcome: ok ? 'success' : 'failure', actor, at, dedupeKey: `imap.polled:${ctx.newId()}`,
          detail: {
            provider: 'imap', connection: row.id, trigger, mode: counts.mode, outcome, captured: counts.captured, duplicates: counts.duplicates, skipped: counts.skipped, failed: counts.failed,
            ...(lastError === null ? {} : { error: lastError }),
          },
        });
      }
      if (stop === 'auth-failed' && previous.lastError !== stop) auditChange(SYSTEM_ACTOR, row.id, 'reauthorize-needed');
    });
    return { outcome, counts };
  }

  async function poll(rowIn: ImapConnectionRow, trigger: 'schedule' | 'owner', actor: SaveSphereActor): Promise<ImapPollRunResult> {
    const counts: ImapPollCounts = { mode: rowIn.walk as ImapPollMode, captured: 0, duplicates: 0, skipped: 0, failed: 0 };
    let stop: 'ok' | 'partial' | ImapConnectionError = 'ok';
    let session: ImapSession | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      let password: string | null;
      try { password = deps.secrets.getPassword(rowIn.id); } catch { throw new RunStop('secret-unreadable'); }
      // A restored Hub has the record but not the password: the owner enters it again.
      if (password === null) throw new RunStop('auth-failed');
      try { session = await open(paramsOf(rowIn, password)); } catch (error) { throw new RunStop(kindOf(error)); }
      password = null;
      const live = session;
      // A session that outlives its run deadline is closed, which fails the call in flight as `unavailable`.
      deadline = setTimeout(() => { void live.close(); }, deps.runDeadlineMs ?? IMAP_RUN_DEADLINE_MS);
      deadline.unref?.();
      const run: Run = { row: rowIn, accountRef: rowIn.accountHash.slice(0, 32), session: live, counts, budget: { messages: caps.messages, calls: caps.calls } };
      try {
        const box = await live.open(rowIn.folder);
        await walk(run, box);
      } catch (error) {
        if (error instanceof RunStop && error.kind === 'partial') stop = 'partial';
        else if (error instanceof RunStop) throw error;
        else if (error instanceof ImapClientError) throw new RunStop(error.kind);
        else throw new RunStop('internal');
      }
    } catch (error) {
      stop = error instanceof RunStop && error.kind !== 'partial' ? error.kind : error instanceof ImapClientError ? error.kind : 'internal';
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
      if (session !== undefined) await session.close().catch(() => undefined);
    }
    return finish(rowIn, trigger, counts, stop, actor);
  }

  async function pollOne(id: string, trigger: 'schedule' | 'owner', actor: SaveSphereActor): Promise<ImapConnectionPollResponse> {
    const row = need(id);
    if (!row.enabled) return { connection: viewOf(row), outcome: 'disabled', counts: null };
    if (running.has(id)) return { connection: viewOf(row), outcome: 'busy', counts: null };
    running.add(id);
    try {
      const result = await poll(row, trigger, actor);
      return { connection: viewOf(store.get(id) ?? row), outcome: result.outcome, counts: result.counts };
    } finally {
      running.delete(id);
    }
  }

  // ---- the service --------------------------------------------------------------------------------------------------------------------------

  return {
    list() {
      return { connections: store.list().map(viewOf), defaultFolder: IMAP_DEFAULT_FOLDER, pollIntervalMinutes: IMAP_POLL_INTERVAL_MINUTES, maxConnections: IMAP_CONNECTIONS_MAX };
    },

    async create(input, actor) {
      const host = input.host.trim();
      const username = input.username;
      const folder = (input.folder ?? IMAP_DEFAULT_FOLDER).trim();
      if (!validHost(host)) throw new ImapRefusal(400, 'invalid', 'The host is not a valid name or address.');
      if (username.trim().length === 0 || folder.length === 0 || input.password.length === 0) throw new ImapRefusal(400, 'invalid', 'The user name, password and folder must not be empty.');
      const accountHash = imapAccountHashOf(host, input.port, username);
      const existing = store.findByAccount(accountHash);
      if (existing === undefined && store.count() >= IMAP_CONNECTIONS_MAX) throw new ImapRefusal(409, 'limit-exceeded', 'The IMAP connection limit is reached. Remove one first.');
      if (existing !== undefined && running.has(existing.id)) throw new ImapRefusal(409, 'unavailable', 'That connection is being polled right now. Try again in a moment.');
      const allowSelfSigned = input.allowSelfSigned === true;
      // Test the login and the folder FIRST: nothing is stored when it fails, and no password is kept for a login that does not work.
      let tested: Awaited<ReturnType<typeof testLogin>>;
      try {
        tested = await testLogin(paramsOf({ host, port: input.port, security: input.security, username, allowSelfSigned }, input.password), folder);
      } catch (error) {
        throw refusalOf(kindOf(error));
      }
      const at = ctx.now();
      const id = existing?.id ?? ctx.newId();
      let previous: string | null = null;
      try { previous = deps.secrets.getPassword(id); } catch { previous = null; }
      const includeExisting = input.includeExisting ?? includeExistingDefault(folder);
      try {
        deps.secrets.putPassword(id, input.password);
        commit(ctx, () => {
          const base = { host, port: input.port, security: input.security, username, usernameHint: maskUsername(username), allowSelfSigned, folder };
          if (existing === undefined) {
            store.insert({ id, accountHash, ...base, ...startPosition(tested.box, includeExisting), at: iso(at) });
          } else {
            // A relink: a new password and settings; the failure state and clock start again. The position is kept when it is still the same folder and UIDVALIDITY, so a re-entered password
            // never makes the Hub fetch the folder again.
            const samePosition = existing.folder === folder && existing.uidValidity === tested.box.uidValidity;
            store.update(id, {
              ...base, linkedAt: iso(at), enabled: true, state: 'never-polled', lastError: null, failures: 0, nextPollAt: null,
              ...(samePosition ? {} : { ...startPosition(tested.box, includeExisting), walk: 'initial' as const }),
            }, iso(at));
          }
          auditChange(actor, id, 'linked', { relinked: existing !== undefined, hostClass: tested.hostClass, security: input.security, selfSigned: allowSelfSigned });
        });
      } catch {
        try { if (previous !== null) deps.secrets.putPassword(id, previous); else deps.secrets.deletePassword(id); } catch { /* the next link replaces it */ }
        throw new ImapRefusal(409, 'unavailable', 'The connection could not be saved.');
      }
      try { deps.markSecretExpected?.(true); } catch { /* provisioning status only */ }
      return viewOf(need(id));
    },

    async listFolders(id) {
      const row = need(id);
      let password: string | null;
      try { password = deps.secrets.getPassword(id); } catch { throw refusalOf('secret-unreadable'); }
      if (password === null) throw refusalOf('auth-failed');
      try {
        return await withSession(paramsOf(row, password), (session) => session.listFolders());
      } catch (error) {
        throw refusalOf(kindOf(error));
      }
    },

    async setFolder(id, input, actor) {
      const row = need(id);
      const folder = input.folder.trim();
      if (folder.length === 0) throw new ImapRefusal(400, 'invalid', 'Choose a folder.');
      if (running.has(id)) throw new ImapRefusal(409, 'unavailable', 'That connection is being polled right now. Try again in a moment.');
      let password: string | null;
      try { password = deps.secrets.getPassword(id); } catch { throw refusalOf('secret-unreadable'); }
      if (password === null) throw refusalOf('auth-failed');
      let tested: Awaited<ReturnType<typeof testLogin>>;
      try { tested = await testLogin(paramsOf(row, password), folder); } catch (error) { throw refusalOf(kindOf(error)); }
      const includeExisting = input.includeExisting ?? includeExistingDefault(folder);
      return commit(ctx, () => {
        const at = ctx.now();
        need(id);
        store.update(id, { folder, ...startPosition(tested.box, includeExisting), walk: 'initial', state: 'never-polled', lastError: null, failures: 0, nextPollAt: null }, iso(at));
        auditChange(actor, id, 'folder-changed');
        return viewOf(need(id));
      });
    },

    setEnabled(id, enabled, actor) {
      need(id);
      return commit(ctx, () => {
        store.update(id, { enabled, ...(enabled ? { nextPollAt: null } : {}) }, iso(ctx.now()));
        auditChange(actor, id, enabled ? 'enabled' : 'disabled');
        return viewOf(need(id));
      });
    },

    remove(id, actor) {
      need(id);
      try { deps.secrets.deletePassword(id); } catch { /* an unreadable map cannot be edited; the row is removed regardless and the password never read again */ }
      commit(ctx, () => {
        store.delete(id);
        auditChange(actor, id, 'removed');
      });
      if (store.count() === 0) { try { deps.markSecretExpected?.(false); } catch { /* provisioning status only */ } }
      return Promise.resolve({ removed: true as const });
    },

    pollNow: (id, actor) => pollOne(id, 'owner', actor),

    async pollDue(signal) {
      const at = ctx.now();
      let polled = 0;
      let attention = false;
      for (const row of store.list()) {
        if (signal?.aborted === true) break;
        if (!row.enabled || (row.state === 'error' && row.lastError !== null && SWEEP_SKIPS.has(row.lastError))) continue;
        if (row.nextPollAt !== null && Date.parse(row.nextPollAt) > at) continue;
        try {
          const result = await pollOne(row.id, 'schedule', SYSTEM_ACTOR);
          if (result.outcome !== 'busy' && result.outcome !== 'disabled') polled += 1;
          if (result.outcome === 'error' || result.outcome === 'backoff') attention = true;
        } catch { attention = true; }
      }
      return { polled, attention };
    },
  };
}
