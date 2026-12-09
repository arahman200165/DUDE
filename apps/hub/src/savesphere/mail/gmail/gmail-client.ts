import type { GmailEndpoints, GmailFetch } from './gmail-oauth.js';

/**
 * A READ-ONLY Gmail REST client (32-SS3, Milestone 907, PD-192). `fetch` only, one host (`gmail.googleapis.com`), and ONE verb: `GET`. There is no code path in this module that sends anything else,
 * so the Hub cannot modify, trash, label or send anything in the owner's mailbox (a spec records every request the connector makes and asserts it). The access token lives in this object's closure for
 * one poll: it is sent only as the `Authorization` header and is never part of a URL, a log line, an error or a returned value. Every failure is a `GmailApiError` of a closed kind with the status and NO
 * Google text (messages echo request content); redirects are refused. A raw message is read through a bounded reader (`GMAIL_RAW_MAX_BYTES` of base64url) so an oversize message is never held.
 */
export const GMAIL_CALL_TIMEOUT_MS = 30_000;
const JSON_CAP_BYTES = 2 * 1024 * 1024;
/** A message the connector keeps is at most 25 MiB decoded (the mail parser's cap); base64url is 4/3 of that, plus the JSON around it. */
export const GMAIL_MESSAGE_MAX_BYTES = 25 * 1024 * 1024;
export const GMAIL_RAW_MAX_BYTES = Math.ceil((GMAIL_MESSAGE_MAX_BYTES * 4) / 3) + 64 * 1024;

export type GmailApiErrorKind = 'unauthorized' | 'api-disabled' | 'insufficient-scope' | 'rate-limited' | 'not-found' | 'unavailable' | 'refused' | 'invalid-response' | 'too-large';

export class GmailApiError extends Error {
  constructor(readonly kind: GmailApiErrorKind, readonly status: number | null) {
    super(`Gmail call failed (${kind}${status === null ? '' : `, ${status}`}).`);
    this.name = 'GmailApiError';
  }
}

export interface GmailProfile { historyId: string; emailAddress: string }
export interface GmailLabel { id: string; name: string; type: 'system' | 'user' }
export interface GmailMessageRef { id: string; threadId: string; labelIds: string[] }
export interface GmailThreadMessage extends GmailMessageRef { sizeEstimate: number | null }
export interface GmailHistoryRecord {
  id: string;
  messagesAdded: GmailMessageRef[];
  /** A message that gained one or more labels (the ids it gained). */
  labelsAdded: Array<{ message: GmailMessageRef; labelIds: string[] }>;
}
export interface GmailHistoryPage { records: GmailHistoryRecord[]; nextPageToken: string | null; historyId: string | null }
export interface GmailMessageList { messages: Array<{ id: string; threadId: string }>; nextPageToken: string | null }
export interface GmailRawMessage extends GmailMessageRef { raw: Uint8Array }

/** The calls the connector makes. Injectable: specs implement the HTTP side with a fake `fetch`. Every one is a GET. */
export interface GmailClient {
  getProfile(): Promise<GmailProfile>;
  listLabels(): Promise<GmailLabel[]>;
  /** `startHistoryId` too old is a `not-found` error (Gmail's 404): the caller re-syncs. */
  listHistory(input: { startHistoryId: string; pageToken?: string; maxResults: number }): Promise<GmailHistoryPage>;
  listMessages(input: { labelId: string; pageToken?: string; maxResults: number }): Promise<GmailMessageList>;
  /** The ids of every message of a thread, oldest first (`format=minimal`: no content). `not-found` when the thread is gone. */
  getThread(threadId: string): Promise<GmailThreadMessage[]>;
  /** One message as raw RFC 822 bytes (`format=raw`). `too-large` when it exceeds the cap; `not-found` when it is gone. */
  getRawMessage(messageId: string): Promise<GmailRawMessage>;
}

export interface GmailClientOptions {
  fetch: GmailFetch;
  endpoints: Pick<GmailEndpoints, 'apiBase'>;
  accessToken: string;
  timeoutMs?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown, max = 256): string | null => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : null);

function refOf(value: unknown): GmailMessageRef | null {
  if (!isRecord(value)) return null;
  const id = str(value.id, 64);
  const threadId = str(value.threadId, 64);
  if (id === null || threadId === null) return null;
  const labelIds = Array.isArray(value.labelIds) ? value.labelIds.filter((l): l is string => typeof l === 'string' && l.length <= 128).slice(0, 100) : [];
  return { id, threadId, labelIds };
}

/** Reads the closed reasons Google puts in an error body (never kept): `accessNotConfigured` and `SERVICE_DISABLED` mean the API is off, `insufficientPermissions` a missing scope, the rate-limit reasons a 403 that is really a 429. */
function reasonsOf(text: string): Set<string> {
  const reasons = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(text);
    const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
    if (error === undefined) return reasons;
    if (Array.isArray(error.errors)) for (const e of error.errors) if (isRecord(e) && typeof e.reason === 'string') reasons.add(e.reason);
    if (Array.isArray(error.details)) for (const d of error.details) if (isRecord(d) && typeof d.reason === 'string') reasons.add(d.reason);
    if (typeof error.status === 'string') reasons.add(error.status);
  } catch { /* not JSON */ }
  return reasons;
}

function kindOf(status: number, reasons: Set<string>): GmailApiErrorKind {
  if (status === 401) return 'unauthorized';
  if (status === 403) {
    if (reasons.has('accessNotConfigured') || reasons.has('SERVICE_DISABLED')) return 'api-disabled';
    if (reasons.has('insufficientPermissions') || reasons.has('ACCESS_TOKEN_SCOPE_INSUFFICIENT')) return 'insufficient-scope';
    if (reasons.has('rateLimitExceeded') || reasons.has('userRateLimitExceeded') || reasons.has('RATE_LIMIT_EXCEEDED')) return 'rate-limited';
    return 'refused';
  }
  if (status === 404) return 'not-found';
  if (status === 429) return 'rate-limited';
  if (status >= 500) return 'unavailable';
  return 'refused';
}

/** Reads a body up to `cap` bytes; `null` when it is larger (the rest is discarded unread). */
async function readCapped(response: Response, cap: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) { try { await response.body?.cancel(); } catch { /* best effort */ } return null; }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) { try { await reader.cancel(); } catch { /* best effort */ } return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createGmailClient(options: GmailClientOptions): GmailClient {
  const base = options.endpoints.apiBase;
  const timeoutMs = options.timeoutMs ?? GMAIL_CALL_TIMEOUT_MS;

  /** The ONE request function: a GET, a fixed base, redirects refused. */
  async function get(path: string, query: Array<[string, string]> = [], cap = JSON_CAP_BYTES): Promise<unknown> {
    const url = new URL(`${base}${path}`);
    for (const [name, value] of query) url.searchParams.append(name, value);
    if (!url.href.startsWith(`${base}/`)) throw new GmailApiError('refused', null);
    let response: Response;
    try {
      response = await options.fetch(url.href, { method: 'GET', headers: { authorization: `Bearer ${options.accessToken}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch { throw new GmailApiError('unavailable', null); }
    let text: string | null;
    try { text = await readCapped(response, response.ok ? cap : 64 * 1024); } catch { throw new GmailApiError('unavailable', response.status); }
    if (!response.ok) throw new GmailApiError(kindOf(response.status, reasonsOf(text ?? '')), response.status);
    if (text === null) throw new GmailApiError('too-large', response.status);
    try { return JSON.parse(text) as unknown; } catch { throw new GmailApiError('invalid-response', response.status); }
  }
  const seg = (value: string): string => encodeURIComponent(value);

  return {
    async getProfile() {
      const json = await get('/profile');
      const historyId = isRecord(json) ? str(json.historyId, 32) : null;
      const emailAddress = isRecord(json) ? str(json.emailAddress, 320) : null;
      if (historyId === null || emailAddress === null || !/^[0-9]+$/.test(historyId)) throw new GmailApiError('invalid-response', 200);
      return { historyId, emailAddress };
    },

    async listLabels() {
      const json = await get('/labels');
      if (!isRecord(json) || !Array.isArray(json.labels)) throw new GmailApiError('invalid-response', 200);
      const out: GmailLabel[] = [];
      for (const entry of json.labels) {
        if (!isRecord(entry)) continue;
        const id = str(entry.id, 128);
        const name = str(entry.name, 512);
        if (id !== null && name !== null) out.push({ id, name, type: entry.type === 'system' ? 'system' : 'user' });
      }
      return out;
    },

    async listHistory({ startHistoryId, pageToken, maxResults }) {
      const query: Array<[string, string]> = [['startHistoryId', startHistoryId], ['historyTypes', 'messageAdded'], ['historyTypes', 'labelAdded'], ['maxResults', String(maxResults)]];
      if (pageToken !== undefined) query.push(['pageToken', pageToken]);
      const json = await get('/history', query);
      if (!isRecord(json)) throw new GmailApiError('invalid-response', 200);
      const records: GmailHistoryRecord[] = [];
      if (Array.isArray(json.history)) {
        for (const entry of json.history) {
          if (!isRecord(entry)) continue;
          const id = str(entry.id, 32);
          if (id === null) continue;
          const messagesAdded: GmailMessageRef[] = [];
          for (const added of Array.isArray(entry.messagesAdded) ? entry.messagesAdded : []) { const ref = isRecord(added) ? refOf(added.message) : null; if (ref !== null) messagesAdded.push(ref); }
          const labelsAdded: GmailHistoryRecord['labelsAdded'] = [];
          for (const added of Array.isArray(entry.labelsAdded) ? entry.labelsAdded : []) {
            const ref = isRecord(added) ? refOf(added.message) : null;
            if (ref === null || !isRecord(added)) continue;
            labelsAdded.push({ message: ref, labelIds: Array.isArray(added.labelIds) ? added.labelIds.filter((l): l is string => typeof l === 'string' && l.length <= 128).slice(0, 100) : [] });
          }
          records.push({ id, messagesAdded, labelsAdded });
        }
      }
      return { records, nextPageToken: str(json.nextPageToken, 2048), historyId: str(json.historyId, 32) };
    },

    async listMessages({ labelId, pageToken, maxResults }) {
      const query: Array<[string, string]> = [['labelIds', labelId], ['maxResults', String(maxResults)]];
      if (pageToken !== undefined) query.push(['pageToken', pageToken]);
      const json = await get('/messages', query);
      if (!isRecord(json)) throw new GmailApiError('invalid-response', 200);
      const messages: GmailMessageList['messages'] = [];
      for (const entry of Array.isArray(json.messages) ? json.messages : []) {
        const id = isRecord(entry) ? str(entry.id, 64) : null;
        const threadId = isRecord(entry) ? str(entry.threadId, 64) : null;
        if (id !== null && threadId !== null) messages.push({ id, threadId });
      }
      return { messages, nextPageToken: str(json.nextPageToken, 2048) };
    },

    async getThread(threadId) {
      const json = await get(`/threads/${seg(threadId)}`, [['format', 'minimal']]);
      if (!isRecord(json) || !Array.isArray(json.messages)) throw new GmailApiError('invalid-response', 200);
      const out: GmailThreadMessage[] = [];
      for (const entry of json.messages) {
        const ref = refOf(entry);
        if (ref === null) continue;
        const size = isRecord(entry) && typeof entry.sizeEstimate === 'number' && Number.isFinite(entry.sizeEstimate) ? entry.sizeEstimate : null;
        out.push({ ...ref, sizeEstimate: size });
      }
      return out;
    },

    async getRawMessage(messageId) {
      const json = await get(`/messages/${seg(messageId)}`, [['format', 'raw']], GMAIL_RAW_MAX_BYTES);
      const ref = refOf(json);
      const raw = isRecord(json) && typeof json.raw === 'string' ? json.raw : null;
      if (ref === null || raw === null || !/^[A-Za-z0-9_-]*={0,2}$/.test(raw)) throw new GmailApiError('invalid-response', 200);
      const bytes = Buffer.from(raw, 'base64url');
      if (bytes.byteLength === 0) throw new GmailApiError('invalid-response', 200);
      if (bytes.byteLength > GMAIL_MESSAGE_MAX_BYTES) throw new GmailApiError('too-large', 200);
      return { ...ref, raw: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    },
  };
}
