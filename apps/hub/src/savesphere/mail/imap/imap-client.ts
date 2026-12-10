import { lookup as dnsLookup } from 'node:dns';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { ImapFlow } from 'imapflow';
import type { ImapFlowOptions } from 'imapflow';
import { IMAP_FOLDERS_MAX } from '@dude-devtools/contracts/hub';
import type { ImapConnectionError, ImapFolder } from '@dude-devtools/contracts/hub';
import { classifyAddress } from '../../../net/safe-fetch/address.js';
import type { AddressClass } from '../../../net/safe-fetch/address.js';
import { MAIL_INPUT_MAX_BYTES } from '../mail-types.js';

/**
 * The IMAP client the connector uses (32-SS3, Milestone 909, PD-192): a thin wrapper over `imapflow` that can only READ, by construction.
 *
 * **Read-only.** The session has exactly these verbs: `open` (the folder is opened with `EXAMINE`, never `SELECT`: `readOnly: true`), `listFolders` (`LIST`), `listRange` (`UID FETCH` of `UID` and `RFC822.SIZE`),
 * `fetchSource` (`UID FETCH BODY.PEEK[]`, which never sets `\Seen`) and `close` (`LOGOUT`). There is no method that stores a flag, deletes, expunges, copies, moves, appends, creates, renames or subscribes,
 * `CLOSE` is never sent (after `EXAMINE` it would be harmless, but the wrapper does not need it), and the spec's IMAP stub records every command a run sends and asserts that none of those verbs appears.
 *
 * **Where it connects (SSRF policy).** The host is the owner's own entry, and a LAN IMAP server is a legitimate target for a self-hosted Hub, so a PRIVATE address (RFC 1918, loopback, unique-local) IS allowed:
 * the route is owner-only, needs step-up and is audited. What is never allowed is the class `net/safe-fetch/address.ts` calls `forbidden` (link-local, the cloud metadata addresses, unspecified, multicast and
 * the IPv6 transition forms): the name is resolved HERE, every answer is classified, a name with ANY forbidden answer is refused, and the connection goes to the first allowed address as a literal (with the
 * name kept for the TLS server name and certificate check), so a rebinding answer between the check and the connection cannot redirect it. There is NO plain-text mode: the wire contract has `tls` and `starttls` only, and a
 * server that cannot do TLS is `tls-failed`.
 *
 * **TLS.** Verification is ON (certificate chain and name, TLS 1.2 or later, `rejectUnauthorized`). The one switch is the per-connection `allowSelfSigned`, off by default, recorded in the audit row as a yes/no;
 * it turns certificate verification off for that connection only. STARTTLS is REQUIRED (`doSTARTTLS: true`) for the `starttls` mode: a server that does not offer it fails with `tls-failed`, never a silent
 * fall back to plain text.
 *
 * **Errors** are the closed `IMAP_CONNECTION_ERRORS` (`ImapClientError.kind`); the message of an `ImapClientError` is the kind itself, so the server's text, the address and the user name can never reach a
 * log, an audit row or an answer through it. Timeouts: connect, greeting and socket inactivity are bounded, and the connector closes a session that outlives its run deadline.
 */
export type ImapClientErrorKind = ImapConnectionError;

export class ImapClientError extends Error {
  constructor(readonly kind: ImapClientErrorKind) {
    super(kind);
    this.name = 'ImapClientError';
  }
}

export interface ImapTimeouts {
  /** TCP (and TLS) connect, ms. */
  connect: number;
  /** The server's greeting, ms. */
  greeting: number;
  /** Inactivity on an open socket, ms. */
  socket: number;
}

export const IMAP_DEFAULT_TIMEOUTS: ImapTimeouts = { connect: 15_000, greeting: 15_000, socket: 60_000 };

export type ResolveAll = (hostname: string) => Promise<LookupAddress[]>;

const defaultResolveAll: ResolveAll = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });

export interface ImapSessionParams {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
  username: string;
  password: string;
  allowSelfSigned: boolean;
  timeouts?: ImapTimeouts;
  /** Spec seam: resolves a name to every address it has. */
  resolveAll?: ResolveAll;
  /** Spec seam: an extra trusted CA (PEM), so a spec can prove verification passes for a certificate it trusts. Never set by `run`. */
  ca?: string;
}

export interface ImapMailboxInfo {
  uidValidity: number;
  uidNext: number;
  exists: number;
}

export interface ImapMessageStub {
  uid: number;
  /** `RFC822.SIZE`, or null when the server did not say. */
  size: number | null;
}

export interface ImapSession {
  /** The class of the address the session connected to (`private` is allowed, see above). */
  readonly hostClass: AddressClass;
  /** Opens the folder READ-ONLY (`EXAMINE`). */
  open(folder: string): Promise<ImapMailboxInfo>;
  listFolders(): Promise<{ folders: ImapFolder[]; truncated: boolean }>;
  /** The messages whose UID lies in `from..to` (both inclusive), ascending, with their sizes. */
  listRange(from: number, to: number): Promise<ImapMessageStub[]>;
  /** The raw RFC 822 source of one UID (`BODY.PEEK[]`), or null when it is gone. */
  fetchSource(uid: number): Promise<Uint8Array | null>;
  /** `LOGOUT` (best effort), then the socket is closed. Safe to call twice. */
  close(): Promise<void>;
}

export type ImapSessionFactory = (params: ImapSessionParams) => Promise<ImapSession>;

const TLS_CODES: ReadonlySet<string> = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'CERT_REVOKED', 'HOSTNAME_MISMATCH', 'ERR_TLS_CERT_ALTNAME_INVALID', 'EPROTO',
]);
const NETWORK_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ETIMEDOUT', 'EADDRNOTAVAIL', 'EACCES']);
const RATE_TEXT = /too many|rate.?limit|throttl|try again later|limit exceeded|temporar/i;

/** Maps whatever `imapflow` (or Node) threw to a closed code. Nothing of the error's text is kept. */
export function classifyImapError(error: unknown): ImapClientErrorKind {
  if (error instanceof ImapClientError) return error.kind;
  const e = (error ?? {}) as { authenticationFailed?: unknown; tlsFailed?: unknown; code?: unknown; responseStatus?: unknown; responseText?: unknown; serverResponseCode?: unknown };
  if (e.authenticationFailed === true) return 'auth-failed';
  const code = typeof e.code === 'string' ? e.code : '';
  if (e.tlsFailed === true || TLS_CODES.has(code) || code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL')) return 'tls-failed';
  if (code === 'ETHROTTLE') return 'rate-limited';
  const responseText = typeof e.responseText === 'string' ? e.responseText : '';
  const serverCode = typeof e.serverResponseCode === 'string' ? e.serverResponseCode : '';
  if (serverCode === 'UNAVAILABLE' || serverCode === 'LIMIT' || (responseText !== '' && RATE_TEXT.test(responseText))) return 'rate-limited';
  if (NETWORK_CODES.has(code)) return 'host-unreachable';
  if (/timeout/i.test(code) || code === 'NoConnection' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED' || code === 'LiteralTooLarge' || code === 'ResponseTooLarge') return 'unavailable';
  if (typeof e.responseStatus === 'string' || code !== '') return 'unavailable';
  return 'internal';
}

/** The address the connection goes to: every answer is classified; ANY forbidden answer refuses the name. */
export async function chooseImapAddress(host: string, resolveAll: ResolveAll = defaultResolveAll): Promise<{ address: string; klass: AddressClass; all: AddressClass[] }> {
  const bare = host.replace(/^\[|\]$/g, '');
  let addresses: string[];
  if (isIP(bare) !== 0) addresses = [bare];
  else {
    try { addresses = (await resolveAll(bare)).map((a) => a.address); } catch { throw new ImapClientError('host-unreachable'); }
  }
  if (addresses.length === 0) throw new ImapClientError('host-unreachable');
  const classes = addresses.map((a) => classifyAddress(a));
  // A name that mixes an allowed address with a metadata or link-local one is hostile: refuse it whole.
  if (classes.includes('forbidden')) throw new ImapClientError('host-unreachable');
  return { address: addresses[0] as string, klass: classes[0] as AddressClass, all: classes };
}

/** A folder path from `LIST`, as the closed wire object. */
const folderOf = (entry: { path: string; name?: string; specialUse?: string | undefined }): ImapFolder => ({
  path: entry.path.slice(0, 512), name: (entry.name ?? entry.path).slice(0, 256) || entry.path.slice(0, 256), specialUse: typeof entry.specialUse === 'string' && entry.specialUse.length > 0 ? entry.specialUse.slice(0, 32) : null,
});

/** Opens a session: resolves and checks the address, connects, verifies TLS, logs in. Throws `ImapClientError` only. */
export const openImapSession: ImapSessionFactory = async (params) => {
  const timeouts = params.timeouts ?? IMAP_DEFAULT_TIMEOUTS;
  const target = await chooseImapAddress(params.host, params.resolveAll);
  const bareHost = params.host.replace(/^\[|\]$/g, '');
  const named = isIP(bareHost) === 0;
  const options: ImapFlowOptions = {
    host: target.address,
    port: params.port,
    secure: params.security === 'tls',
    doSTARTTLS: params.security === 'starttls',
    ...(named ? { servername: bareHost } : {}),
    auth: { user: params.username, pass: params.password },
    // Logging is off: imapflow's raw logs would carry the LOGIN line.
    logger: false,
    disableCompression: true,
    disableAutoEnable: true,
    disableAutoIdle: true,
    connectionTimeout: timeouts.connect,
    greetingTimeout: timeouts.greeting,
    socketTimeout: timeouts.socket,
    // A lying server cannot make the Hub buffer more than one message at the mail cap (plus framing).
    maxLiteralSize: MAIL_INPUT_MAX_BYTES + 1024 * 1024,
    maxResponseSize: 2 * (MAIL_INPUT_MAX_BYTES + 1024 * 1024),
    clientInfo: { name: 'DUDE-DevTools Hub' },
    tls: { rejectUnauthorized: !params.allowSelfSigned, minVersion: 'TLSv1.2' as const, ...(named ? { servername: bareHost } : {}), ...(params.ca === undefined ? {} : { ca: params.ca }) },
  };
  const client = new ImapFlow(options);
  // An error event with no listener would be thrown by the emitter; the failing command reports it.
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (error) {
    try { client.close(); } catch { /* already closed */ }
    throw new ImapClientError(classifyImapError(error));
  }
  let closed = false;
  const closeNow = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try { await client.logout(); } catch { /* the socket may already be gone */ }
    try { client.close(); } catch { /* idempotent */ }
  };
  const guard = async <T>(run: () => Promise<T>, folderStep = false): Promise<T> => {
    try { return await run(); } catch (error) {
      const e = error as { responseStatus?: unknown };
      if (folderStep && (e.responseStatus === 'NO' || e.responseStatus === 'BAD')) throw new ImapClientError('folder-not-found');
      throw new ImapClientError(classifyImapError(error));
    }
  };
  return {
    hostClass: target.klass,
    open: (folder) => guard(async () => {
      const box = await client.mailboxOpen(folder, { readOnly: true });
      return { uidValidity: Number(box.uidValidity), uidNext: Number(box.uidNext), exists: Number(box.exists) };
    }, true),
    listFolders: () => guard(async () => {
      const entries = await client.list();
      const folders: ImapFolder[] = [];
      let truncated = false;
      for (const entry of entries) {
        if (entry.flags?.has('\\Noselect') === true || entry.flags?.has('\\NonExistent') === true) continue;
        if (folders.length >= IMAP_FOLDERS_MAX) { truncated = true; break; }
        folders.push(folderOf(entry));
      }
      return { folders, truncated };
    }),
    listRange: (from, to) => guard(async () => {
      const found = await client.fetchAll(`${from}:${to}`, { uid: true, size: true }, { uid: true });
      const out: ImapMessageStub[] = [];
      for (const message of found) if (message.uid >= from && message.uid <= to) out.push({ uid: message.uid, size: typeof message.size === 'number' ? message.size : null });
      return out.sort((a, b) => a.uid - b.uid);
    }),
    fetchSource: (uid) => guard(async () => {
      const message = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      if (message === false || message.source === undefined) return null;
      return message.source;
    }),
    close: closeNow,
  };
};
