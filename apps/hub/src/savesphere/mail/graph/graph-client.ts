import type { GraphEndpoints, GraphFetch } from './graph-oauth.js';

/**
 * A READ-ONLY Microsoft Graph client (32-SS3, Milestone 908, PD-192), ported from the Milestone 892 spike (`docs/delivery/spikes/ss3/mail/src/graph-client.ts`). `fetch` only, one host (`graph.microsoft.com`)
 * and ONE verb: `GET`. There is no code path here that sends anything else, so the Hub cannot modify, move, delete, send or mark anything in the owner's mailbox or Teams (a spec records every request).
 * The access token lives in this object's closure for one poll and is sent only as the `Authorization` header; it is never part of a URL, a log line, an error or a returned value.
 *
 * Kept from the spike: `@odata.nextLink` and `@odata.deltaLink` paging with a SAME-ORIGIN guard (an absolute link to another host must never receive the bearer token, and a stored delta link is checked
 * the same way), `Retry-After` (seconds or an HTTP date) with capped exponential backoff and equal jitter when it is absent (OneNote documents none on a 429), one forced token refresh on a 401, and delta
 * rounds that report `resync` on a 410 or `syncStateNotFound`. Added: redirects refused, a call timeout, a bounded JSON body and a bounded raw message, `Prefer: IdType="ImmutableId"` on every call (a
 * message id must survive a move between folders, because it is part of the capture key), and every failure a `GraphApiError` of a closed kind with NO Microsoft text.
 */
export const GRAPH_CALL_TIMEOUT_MS = 30_000;
const JSON_CAP_BYTES = 2 * 1024 * 1024;
/** A message the connector keeps is at most 25 MiB (the mail parser's cap). */
export const GRAPH_MESSAGE_MAX_BYTES = 25 * 1024 * 1024;
const THROTTLE_STATUSES: readonly number[] = [429, 503, 504];

export type GraphApiErrorKind = 'unauthorized' | 'forbidden' | 'not-found' | 'gone' | 'rate-limited' | 'unavailable' | 'invalid-response' | 'too-large' | 'refused';

export class GraphApiError extends Error {
  /** Microsoft's own short error code (`ErrorItemNotFound`, `syncStateNotFound`): a closed-looking token, never free text; kept only for classification. */
  readonly code: string;
  constructor(readonly kind: GraphApiErrorKind, readonly status: number | null, code = '') {
    super(`Graph call failed (${kind}${status === null ? '' : `, ${status}`}).`);
    this.name = 'GraphApiError';
    this.code = /^[A-Za-z0-9_.]{1,80}$/.test(code) ? code : '';
  }
}

export interface GraphClientOptions {
  fetch: GraphFetch;
  endpoints: Pick<GraphEndpoints, 'apiBase'>;
  /** The access token; with `forceRefresh` the caller refreshes first (a 401 asks once). */
  getToken: (opts?: { forceRefresh?: boolean }) => Promise<string>;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Spec seams. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface GraphMe { id: string; address: string }
export interface GraphFolderInfo { id: string; name: string; parentId: string | null; totalItems: number; childCount: number }
export interface GraphMailItem { id: string; receivedAt: string | null; modifiedAt: string | null; categories: string[]; isDraft: boolean }
export interface GraphDeltaPage { items: GraphMailItem[]; nextLink: string | null; deltaLink: string | null; resync: boolean }
export interface GraphCategoryPage { items: GraphMailItem[]; nextLink: string | null }
export interface GraphChat { id: string; chatType: string }
export interface GraphChatMessage { id: string; createdAt: string | null; modifiedAt: string; messageType: string; deleted: boolean; contentType: 'text' | 'html'; content: string; /** Files attached to the message, as links (Milestone 918: the Teams importer; never downloaded). */ attachments?: Array<{ name: string; url: string | null }> }

/** A OneNote notebook, section group or section (Milestone 918). */
export interface GraphNoteContainer { id: string; name: string; modifiedAt: string | null }
/** A OneNote page as listed (its content is a separate call). */
export interface GraphNotePage { id: string; title: string; createdAt: string | null; modifiedAt: string | null }
export interface GraphNotePageContent { html: string; ink: Uint8Array | null }
export interface GraphNoteResource { bytes: Uint8Array; mediaType: string | null }
export type GraphNoteParent = { kind: 'notebook' | 'group'; id: string };
/** A page of a OneNote listing: `nextLink` continues it (the same-origin guard applies). */
export interface GraphNotePageOf<T> { items: T[]; nextLink: string | null }

/** One page of HTML is at most this big (OneNote pages with inline data are far smaller; a bigger answer is `too-large`). */
export const GRAPH_NOTE_PAGE_MAX_BYTES = 8 * 1024 * 1024;
/** One OneNote resource (picture, file) is at most this big; a bigger one is `too-large` and is not kept. */
export const GRAPH_NOTE_RESOURCE_MAX_BYTES = 64 * 1024 * 1024;

/** The calls the connector makes. Injectable through `fetch`: specs implement the HTTP side. Every one is a GET. */
export interface GraphClient {
  getMe(): Promise<GraphMe>;
  /** Top-level folders of the mailbox. */
  listFolders(): Promise<GraphFolderInfo[]>;
  listChildFolders(folderId: string): Promise<GraphFolderInfo[]>;
  /** `not-found` when the folder is gone. */
  getFolder(folderId: string): Promise<GraphFolderInfo>;
  /** The first page of a folder's message delta (or the next page / stored delta link, when a link is given). `since` is a `receivedDateTime` lower bound for a first request only. */
  mailDeltaPage(input: { folderId: string; link?: string; since?: string | null; pageSize: number }): Promise<GraphDeltaPage>;
  /** Messages of the whole mailbox carrying one category, oldest change first, from a `lastModifiedDateTime` lower bound (or a next link). */
  categoryPage(input: { category: string; from?: string | null; link?: string; pageSize: number }): Promise<GraphCategoryPage>;
  /** One message as raw MIME (`/$value`). `too-large` over the cap; `not-found` when it is gone. */
  getRawMessage(messageId: string): Promise<Uint8Array>;
  /** The Teams self-chat: `48:notes` first, else a one-on-one chat whose only member is the signed-in user. `null` when there is none. */
  findSelfChat(meId: string): Promise<GraphChat | null>;
  /** Newest first, `lastModifiedDateTime gt since` (a chat-message delta is not available to delegated callers). One page; `nextLink` continues. */
  chatMessagesPage(input: { chatId: string; since?: string | null; link?: string; pageSize: number }): Promise<{ items: GraphChatMessage[]; nextLink: string | null }>;

  // ---- OneNote (Milestone 918, the OneNote importer; read only like everything here) ----------------------------------------------------------------------------------------------------------------------
  /** The signed-in user's notebooks. `link` is a next link. */
  listNotebooks(link?: string): Promise<GraphNotePageOf<GraphNoteContainer>>;
  /** The section groups of a notebook or of a section group. */
  listSectionGroups(parent: GraphNoteParent, link?: string): Promise<GraphNotePageOf<GraphNoteContainer>>;
  /** The sections of a notebook or of a section group. */
  listSections(parent: GraphNoteParent, link?: string): Promise<GraphNotePageOf<GraphNoteContainer>>;
  /** The pages of a section (a hundred at a time). */
  listPages(sectionId: string, link?: string): Promise<GraphNotePageOf<GraphNotePage>>;
  /** A page as HTML; with `includeInk` the request carries `includeinkML=true` (community documented only) and an ink part of a multipart answer is returned as `ink`. */
  getPageContent(pageId: string, options?: { includeInk?: boolean }): Promise<GraphNotePageContent>;
  /** A resource (picture or file) of a page: the id is the one in the page HTML's `/resources/{id}/$value` URL. */
  getNoteResource(resourceId: string): Promise<GraphNoteResource>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown, max = 1024): string | null => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : null);

export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null || value === '') return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

async function readCapped(response: Response, cap: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) { try { await response.body?.cancel(); } catch { /* best effort */ } return null; }
  if (response.body === null) return new Uint8Array(0);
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
  return Buffer.concat(chunks);
}

const kindOf = (status: number, code: string): GraphApiErrorKind => {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  if (status === 410 || code === 'syncStateNotFound' || code === 'resyncRequired') return 'gone';
  if (status === 429) return 'rate-limited';
  if (status >= 500) return 'unavailable';
  return 'refused';
};

const mailItemOf = (value: unknown): GraphMailItem | null => {
  if (!isRecord(value)) return null;
  const id = str(value['id'], 512);
  if (id === null) return null;
  const categories = Array.isArray(value['categories']) ? value['categories'].filter((c): c is string => typeof c === 'string' && c.length <= 255).slice(0, 50) : [];
  return { id, receivedAt: str(value['receivedDateTime'], 40), modifiedAt: str(value['lastModifiedDateTime'], 40), categories, isDraft: value['isDraft'] === true };
};

const containerOf = (value: unknown): GraphNoteContainer | null => {
  if (!isRecord(value)) return null;
  const id = str(value['id'], 512);
  if (id === null) return null;
  return { id, name: typeof value['displayName'] === 'string' ? value['displayName'].slice(0, 1000) : '', modifiedAt: str(value['lastModifiedDateTime'], 40) };
};

const folderOf = (value: unknown): GraphFolderInfo | null => {
  if (!isRecord(value)) return null;
  const id = str(value['id'], 512);
  const name = str(value['displayName'], 256);
  if (id === null || name === null) return null;
  const total = typeof value['totalItemCount'] === 'number' && Number.isFinite(value['totalItemCount']) ? Math.max(0, Math.trunc(value['totalItemCount'])) : 0;
  const children = typeof value['childFolderCount'] === 'number' && Number.isFinite(value['childFolderCount']) ? Math.max(0, Math.trunc(value['childFolderCount'])) : 0;
  return { id, name, parentId: str(value['parentFolderId'], 512), totalItems: total, childCount: children };
};

/** The parts of a `multipart/*` body (headers lower-cased, body bytes), split on the boundary. Used only for the best-effort ink request; a body that is not multipart is one part. */
export function splitMultipart(body: Uint8Array, contentType: string | null): Array<{ headers: Map<string, string>; body: Uint8Array }> {
  const boundary = /boundary\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? '')?.[1];
  if (boundary === undefined || !/multipart\//i.test(contentType ?? '')) return [{ headers: new Map(), body }];
  const buffer = Buffer.from(body);
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Array<{ headers: Map<string, string>; body: Uint8Array }> = [];
  let at = buffer.indexOf(delimiter);
  while (at >= 0 && parts.length < 8) {
    const start = at + delimiter.length;
    if (buffer.subarray(start, start + 2).toString() === '--') break;
    const next = buffer.indexOf(delimiter, start);
    if (next < 0) break;
    let chunk = buffer.subarray(start, next);
    if (chunk.subarray(0, 2).toString() === '\r\n') chunk = chunk.subarray(2);
    else if (chunk[0] === 0x0a) chunk = chunk.subarray(1);
    const headerEnd = chunk.indexOf('\r\n\r\n');
    const lf = headerEnd < 0 ? chunk.indexOf('\n\n') : -1;
    const split = headerEnd >= 0 ? headerEnd : lf;
    const gap = headerEnd >= 0 ? 4 : 2;
    const headers = new Map<string, string>();
    if (split >= 0) {
      for (const line of chunk.subarray(0, split).toString('latin1').split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
    }
    let content = split >= 0 ? chunk.subarray(split + gap) : chunk;
    if (content.subarray(-2).toString() === '\r\n') content = content.subarray(0, -2);
    parts.push({ headers, body: content });
    at = next;
  }
  return parts;
}

export function createGraphClient(options: GraphClientOptions): GraphClient {
  const base = new URL(options.endpoints.apiBase);
  const timeoutMs = options.timeoutMs ?? GRAPH_CALL_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? 5;
  const baseDelay = options.baseDelayMs ?? 500;
  const maxDelay = options.maxDelayMs ?? 30_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const seg = (value: string): string => encodeURIComponent(value);

  /** The same-origin guard: a path under the Graph base, or an absolute link that STAYS on the Graph origin (and under the same version path). */
  function resolve(pathOrUrl: string): URL {
    let url: URL;
    try { url = pathOrUrl.startsWith('/') ? new URL(`${base.origin}${base.pathname.replace(/\/$/, '')}${pathOrUrl}`) : new URL(pathOrUrl); } catch { throw new GraphApiError('refused', null); }
    if (url.origin !== base.origin) throw new GraphApiError('refused', null);
    return url;
  }

  /** The ONE request function: a GET, redirects refused, throttling and one 401 refresh handled. Returns the response (the caller reads and classifies it). */
  async function raw(pathOrUrl: string, extra: Record<string, string> = {}): Promise<Response> {
    const url = resolve(pathOrUrl);
    let forceRefresh = false;
    let refreshed = false;
    for (let attempt = 0; ; attempt += 1) {
      const token = await options.getToken({ forceRefresh });
      forceRefresh = false;
      let response: Response;
      try {
        response = await options.fetch(url.href, {
          method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: { authorization: `Bearer ${token}`, accept: 'application/json', prefer: 'IdType="ImmutableId"', ...extra },
        });
      } catch { throw new GraphApiError('unavailable', null); }
      if (response.status === 401 && !refreshed) {
        refreshed = true; forceRefresh = true; attempt -= 1;
        try { await response.body?.cancel(); } catch { /* best effort */ }
        continue;
      }
      if (THROTTLE_STATUSES.includes(response.status) && attempt < maxRetries) {
        const retryAfter = parseRetryAfter(response.headers.get('retry-after'), now());
        let wait: number;
        if (retryAfter !== null) wait = Math.min(retryAfter, 10 * 60_000);
        else { const exp = Math.min(maxDelay, baseDelay * 2 ** attempt); wait = Math.round(exp / 2 + random() * (exp / 2)); }
        try { await response.body?.cancel(); } catch { /* best effort */ }
        await sleep(wait);
        continue;
      }
      return response;
    }
  }

  async function failure(response: Response): Promise<GraphApiError> {
    let code = '';
    try {
      const bytes = await readCapped(response, 64 * 1024);
      const parsed: unknown = bytes === null ? null : JSON.parse(Buffer.from(bytes).toString('utf8'));
      const error = isRecord(parsed) && isRecord(parsed['error']) ? parsed['error'] : undefined;
      if (typeof error?.['code'] === 'string') code = error['code'];
    } catch { /* not JSON */ }
    return new GraphApiError(kindOf(response.status, code), response.status, code);
  }

  async function json(pathOrUrl: string, extra?: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await raw(pathOrUrl, extra);
    if (!response.ok) throw await failure(response);
    let bytes: Uint8Array | null;
    try { bytes = await readCapped(response, JSON_CAP_BYTES); } catch { throw new GraphApiError('unavailable', response.status); }
    if (bytes === null) throw new GraphApiError('too-large', response.status);
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw new GraphApiError('invalid-response', response.status); }
    if (!isRecord(parsed)) throw new GraphApiError('invalid-response', response.status);
    return parsed;
  }

  const link = (value: unknown): string | null => str(value, 8192);
  const valueArray = (body: Record<string, unknown>): unknown[] => (Array.isArray(body['value']) ? body['value'] : []);
  const odataQuote = (value: string): string => value.replace(/'/g, "''");
  const FOLDER_SELECT = 'id,displayName,parentFolderId,totalItemCount,childFolderCount';
  const MAIL_SELECT = 'id,receivedDateTime,lastModifiedDateTime,categories,isDraft';

  async function pagedFolders(path: string): Promise<GraphFolderInfo[]> {
    const out: GraphFolderInfo[] = [];
    let next: string | null = path;
    for (let pages = 0; next !== null && pages < 10; pages += 1) {
      const body = await json(next);
      for (const entry of valueArray(body)) { const folder = folderOf(entry); if (folder !== null) out.push(folder); }
      next = link(body['@odata.nextLink']);
    }
    return out;
  }

  return {
    async getMe() {
      const body = await json('/me?$select=id,mail,userPrincipalName');
      const id = str(body['id'], 128);
      const address = str(body['mail'], 320) ?? str(body['userPrincipalName'], 320);
      if (id === null || address === null) throw new GraphApiError('invalid-response', 200);
      return { id, address };
    },

    listFolders: () => pagedFolders(`/me/mailFolders?$top=100&$select=${FOLDER_SELECT}`),
    listChildFolders: (folderId) => pagedFolders(`/me/mailFolders/${seg(folderId)}/childFolders?$top=100&$select=${FOLDER_SELECT}`),

    async getFolder(folderId) {
      const folder = folderOf(await json(`/me/mailFolders/${seg(folderId)}?$select=${FOLDER_SELECT}`));
      if (folder === null) throw new GraphApiError('invalid-response', 200);
      return folder;
    },

    async mailDeltaPage({ folderId, link: given, since, pageSize }) {
      const path = given ?? `/me/mailFolders/${seg(folderId)}/messages/delta?$select=${MAIL_SELECT}${since === null || since === undefined ? '' : `&$filter=${encodeURIComponent(`receivedDateTime ge ${since}`)}`}`;
      const response = await raw(path, { prefer: `odata.maxpagesize=${pageSize}, IdType="ImmutableId"` });
      if (response.status === 410) { try { await response.body?.cancel(); } catch { /* best effort */ } return { items: [], nextLink: null, deltaLink: null, resync: true }; }
      if (!response.ok) {
        const error = await failure(response);
        if (error.kind === 'gone') return { items: [], nextLink: null, deltaLink: null, resync: true };
        throw error;
      }
      let bytes: Uint8Array | null;
      try { bytes = await readCapped(response, JSON_CAP_BYTES); } catch { throw new GraphApiError('unavailable', response.status); }
      if (bytes === null) throw new GraphApiError('too-large', response.status);
      let body: unknown;
      try { body = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw new GraphApiError('invalid-response', response.status); }
      if (!isRecord(body)) throw new GraphApiError('invalid-response', response.status);
      const items: GraphMailItem[] = [];
      for (const entry of valueArray(body)) {
        if (isRecord(entry) && entry['@removed'] !== undefined) continue; // a removal is never a capture
        const item = mailItemOf(entry);
        if (item !== null) items.push(item);
      }
      return { items, nextLink: link(body['@odata.nextLink']), deltaLink: link(body['@odata.deltaLink']), resync: false };
    },

    async categoryPage({ category, from, link: given, pageSize }) {
      // `lastModifiedDateTime` leads the filter and is the order, so applying a category to an OLD message (its receivedDateTime is old, its last change is new) is still seen.
      const filter = `lastModifiedDateTime ge ${from ?? '1970-01-01T00:00:00Z'} and categories/any(c:c eq '${odataQuote(category)}')`;
      const path = given ?? `/me/messages?$select=${MAIL_SELECT}&$top=${pageSize}&$filter=${encodeURIComponent(filter)}&$orderby=${encodeURIComponent('lastModifiedDateTime asc')}`;
      const body = await json(path);
      const items: GraphMailItem[] = [];
      for (const entry of valueArray(body)) { const item = mailItemOf(entry); if (item !== null) items.push(item); }
      return { items, nextLink: link(body['@odata.nextLink']) };
    },

    async getRawMessage(messageId) {
      const response = await raw(`/me/messages/${seg(messageId)}/$value`, { accept: 'message/rfc822, */*' });
      if (!response.ok) throw await failure(response);
      let bytes: Uint8Array | null;
      try { bytes = await readCapped(response, GRAPH_MESSAGE_MAX_BYTES); } catch { throw new GraphApiError('unavailable', response.status); }
      if (bytes === null) throw new GraphApiError('too-large', response.status);
      if (bytes.byteLength === 0) throw new GraphApiError('invalid-response', response.status);
      return bytes;
    },

    async findSelfChat(meId) {
      try {
        const body = await json('/me/chats/48:notes');
        const id = str(body['id'], 256);
        if (id !== null) return { id, chatType: str(body['chatType'], 40) ?? 'oneOnOne' };
      } catch (error) {
        if (!(error instanceof GraphApiError) || (error.kind !== 'not-found' && error.kind !== 'refused' && error.kind !== 'forbidden')) throw error;
      }
      // Fallback: a one-on-one chat whose members are all the signed-in user (the self-chat), among the newest 50 chats.
      const body = await json('/me/chats?$top=50&$expand=members');
      for (const entry of valueArray(body)) {
        if (!isRecord(entry) || entry['chatType'] !== 'oneOnOne') continue;
        const id = str(entry['id'], 256);
        const members = Array.isArray(entry['members']) ? entry['members'] : [];
        if (id !== null && members.length > 0 && members.every((m) => isRecord(m) && typeof m['userId'] === 'string' && m['userId'].toLowerCase() === meId.toLowerCase())) return { id, chatType: 'oneOnOne' };
      }
      return null;
    },

    async listNotebooks(given) {
      const body = await json(given ?? `/me/onenote/notebooks?$select=id,displayName,lastModifiedDateTime&$top=100`);
      return { items: valueArray(body).map(containerOf).filter((c): c is GraphNoteContainer => c !== null), nextLink: link(body['@odata.nextLink']) };
    },

    async listSectionGroups(parent, given) {
      const root = parent.kind === 'notebook' ? 'notebooks' : 'sectionGroups';
      const body = await json(given ?? `/me/onenote/${root}/${seg(parent.id)}/sectionGroups?$select=id,displayName,lastModifiedDateTime&$top=100`);
      return { items: valueArray(body).map(containerOf).filter((c): c is GraphNoteContainer => c !== null), nextLink: link(body['@odata.nextLink']) };
    },

    async listSections(parent, given) {
      const root = parent.kind === 'notebook' ? 'notebooks' : 'sectionGroups';
      const body = await json(given ?? `/me/onenote/${root}/${seg(parent.id)}/sections?$select=id,displayName,lastModifiedDateTime&$top=100`);
      return { items: valueArray(body).map(containerOf).filter((c): c is GraphNoteContainer => c !== null), nextLink: link(body['@odata.nextLink']) };
    },

    async listPages(sectionId, given) {
      const body = await json(given ?? `/me/onenote/sections/${seg(sectionId)}/pages?$select=id,title,createdDateTime,lastModifiedDateTime&$top=100`);
      const items: GraphNotePage[] = [];
      for (const entry of valueArray(body)) {
        if (!isRecord(entry)) continue;
        const id = str(entry['id'], 512);
        if (id === null) continue;
        items.push({ id, title: typeof entry['title'] === 'string' ? entry['title'].slice(0, 1000) : '', createdAt: str(entry['createdDateTime'], 40), modifiedAt: str(entry['lastModifiedDateTime'], 40) });
      }
      return { items, nextLink: link(body['@odata.nextLink']) };
    },

    async getPageContent(pageId, options = {}) {
      const response = await raw(`/me/onenote/pages/${seg(pageId)}/content${options.includeInk === true ? '?includeinkML=true' : ''}`, { accept: 'text/html, multipart/mixed, */*' });
      if (!response.ok) throw await failure(response);
      let bytes: Uint8Array | null;
      try { bytes = await readCapped(response, GRAPH_NOTE_PAGE_MAX_BYTES); } catch { throw new GraphApiError('unavailable', response.status); }
      if (bytes === null) throw new GraphApiError('too-large', response.status);
      const type = response.headers.get('content-type');
      if (options.includeInk !== true || !/multipart\//i.test(type ?? '')) return { html: Buffer.from(bytes).toString('utf8'), ink: null };
      // The ink request may answer in parts: the HTML part is the page, an InkML part (or an XML part that is not the page) is the ink.
      const parts = splitMultipart(bytes, type);
      const htmlPart = parts.find((p) => /text\/html/i.test(p.headers.get('content-type') ?? '')) ?? parts.find((p) => /^\s*<(?:!doctype|html)/i.test(Buffer.from(p.body.subarray(0, 64)).toString('utf8')));
      if (htmlPart === undefined) throw new GraphApiError('invalid-response', response.status);
      const inkPart = parts.find((p) => p !== htmlPart && (/ink/i.test(p.headers.get('content-type') ?? '') || /<ink/i.test(Buffer.from(p.body.subarray(0, 512)).toString('utf8'))));
      return { html: Buffer.from(htmlPart.body).toString('utf8'), ink: inkPart === undefined ? null : inkPart.body };
    },

    async getNoteResource(resourceId) {
      const response = await raw(`/me/onenote/resources/${seg(resourceId)}/$value`, { accept: '*/*' });
      if (!response.ok) throw await failure(response);
      let bytes: Uint8Array | null;
      try { bytes = await readCapped(response, GRAPH_NOTE_RESOURCE_MAX_BYTES); } catch { throw new GraphApiError('unavailable', response.status); }
      if (bytes === null) throw new GraphApiError('too-large', response.status);
      return { bytes, mediaType: response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? null };
    },

    async chatMessagesPage({ chatId, since, link: given, pageSize }) {
      const filter = since === null || since === undefined ? '' : `&$filter=${encodeURIComponent(`lastModifiedDateTime gt ${since}`)}`;
      const path = given ?? `/me/chats/${seg(chatId)}/messages?$top=${pageSize}&$orderby=${encodeURIComponent('lastModifiedDateTime desc')}${filter}`;
      const body = await json(path);
      const items: GraphChatMessage[] = [];
      for (const entry of valueArray(body)) {
        if (!isRecord(entry)) continue;
        const id = str(entry['id'], 256);
        const modifiedAt = str(entry['lastModifiedDateTime'], 40) ?? str(entry['createdDateTime'], 40);
        if (id === null || modifiedAt === null) continue;
        const content = isRecord(entry['body']) && typeof entry['body']['content'] === 'string' ? entry['body']['content'].slice(0, 512 * 1024) : '';
        items.push({
          id, createdAt: str(entry['createdDateTime'], 40), modifiedAt, messageType: str(entry['messageType'], 40) ?? 'message', deleted: entry['deletedDateTime'] !== null && entry['deletedDateTime'] !== undefined,
          contentType: isRecord(entry['body']) && entry['body']['contentType'] === 'html' ? 'html' : 'text', content,
          attachments: (Array.isArray(entry['attachments']) ? entry['attachments'] : []).slice(0, 20).filter(isRecord).map((a) => ({ name: typeof a['name'] === 'string' ? a['name'].slice(0, 200) : 'attachment', url: str(a['contentUrl'], 2048) })),
        });
      }
      return { items, nextLink: link(body['@odata.nextLink']) };
    },
  };
}
