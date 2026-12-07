// Minimal typed Microsoft Graph client prototype for the SaveSphere Microsoft connector (PD-192).
// fetch-based, erasable TypeScript only (runs on Node 24 type stripping). Delegated tokens only (the caller owns OAuth + refresh).
//
// Behaviours proven against a local fake server (test/graph-client.test.mjs):
//  - 429/503/504: honours Retry-After (delta-seconds or HTTP-date); when absent (OneNote documents NO Retry-After on 429) uses capped exponential backoff with jitter.
//  - 401: asks the token provider once for a forced refresh, then retries once.
//  - @odata.nextLink paging that REFUSES links to another origin (a hostile/mangled nextLink must never receive the bearer token).
//  - delta rounds: follows nextLink until deltaLink, separates `@removed`, and reports `resync` on 410 / syncStateNotFound.
//  - OneNote page HTML: extracts resources (img data-fullres-src preferred over src, object data) for download.

export type TokenProvider = (opts?: { forceRefresh?: boolean }) => Promise<string>;

export interface GraphClientOptions {
  getToken: TokenProvider;
  baseUrl?: string; // default https://graph.microsoft.com/v1.0
  fetch?: typeof fetch;
  maxRetries?: number; // default 5
  baseDelayMs?: number; // default 500
  maxDelayMs?: number; // default 30_000
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  onThrottle?: (info: { status: number; attempt: number; waitMs: number; source: 'retry-after' | 'backoff' }) => void;
}

export class GraphError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  constructor(status: number, code: string, message: string, requestId?: string) {
    super(`Graph ${status} ${code}: ${message}`);
    this.name = 'GraphError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export interface Page<T> { value: T[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string }
export interface DeltaRound<T> { items: T[]; removedIds: string[]; deltaLink: string | null; resync: boolean }

export interface Notebook { id: string; displayName: string; lastModifiedDateTime?: string; sectionsUrl?: string; sectionGroupsUrl?: string }
export interface Section { id: string; displayName: string; pagesUrl?: string }
export interface OneNotePage { id: string; title: string; createdDateTime?: string; lastModifiedDateTime?: string; contentUrl?: string }
export interface Chat { id: string; chatType: 'oneOnOne' | 'group' | 'meeting' | 'unknownFutureValue'; topic?: string | null }
export interface ChatMessage { id: string; createdDateTime: string; lastModifiedDateTime?: string; messageType?: string; body?: { contentType: 'text' | 'html'; content: string }; from?: unknown }
export interface MailMessage { id: string; subject?: string; receivedDateTime?: string; categories?: string[]; conversationId?: string; internetMessageId?: string; '@removed'?: { reason: string } }
export interface OneNoteResource { url: string; kind: 'image' | 'file'; fullRes: boolean; mimeType?: string }

const THROTTLE_STATUSES = [429, 503, 504];
const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

export function createGraphClient(opts: GraphClientOptions) {
  const base = new URL(opts.baseUrl ?? 'https://graph.microsoft.com/v1.0');
  const doFetch = opts.fetch ?? fetch;
  const maxRetries = opts.maxRetries ?? 5;
  const baseDelay = opts.baseDelayMs ?? 500;
  const maxDelay = opts.maxDelayMs ?? 30_000;
  const sleep = opts.sleep ?? sleepDefault;
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;

  /** Same-origin guard: absolute URLs (nextLink, deltaLink, resource URLs) must stay on the Graph origin or the token would leak. */
  function resolve(pathOrUrl: string): URL {
    const u = pathOrUrl.startsWith('/') ? new URL(base.origin + base.pathname.replace(/\/$/, '') + pathOrUrl) : new URL(pathOrUrl);
    if (u.origin !== base.origin) throw new GraphError(0, 'CrossOriginRefused', `refusing to send credentials to ${u.origin}`);
    return u;
  }

  async function raw(pathOrUrl: string, init: { headers?: Record<string, string> } = {}): Promise<Response> {
    const url = resolve(pathOrUrl);
    let forceRefresh = false;
    let refreshedOnce = false;
    for (let attempt = 0; ; attempt++) {
      const token = await opts.getToken({ forceRefresh });
      forceRefresh = false;
      const res = await doFetch(url, { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...init.headers } });
      if (res.status === 401 && !refreshedOnce) { // expired/revoked access token: one forced refresh, then retry without consuming a throttle attempt
        refreshedOnce = true; forceRefresh = true; attempt--;
        await res.body?.cancel();
        continue;
      }
      if (THROTTLE_STATUSES.includes(res.status) && attempt < maxRetries) {
        const wait = waitFor(res, attempt);
        await res.body?.cancel();
        opts.onThrottle?.({ status: res.status, attempt, waitMs: wait.ms, source: wait.source });
        await sleep(wait.ms);
        continue;
      }
      return res;
    }
  }

  function waitFor(res: Response, attempt: number): { ms: number; source: 'retry-after' | 'backoff' } {
    const ra = parseRetryAfter(res.headers.get('retry-after'), now());
    if (ra !== null) return { ms: Math.min(ra, 10 * 60_000), source: 'retry-after' };
    const exp = Math.min(maxDelay, baseDelay * 2 ** attempt);
    return { ms: Math.round(exp / 2 + random() * (exp / 2)), source: 'backoff' }; // equal jitter
  }

  async function json<T>(pathOrUrl: string, init?: { headers?: Record<string, string> }): Promise<T> {
    const res = await raw(pathOrUrl, init);
    if (!res.ok) throw await toError(res);
    return (await res.json()) as T;
  }

  async function toError(res: Response): Promise<GraphError> {
    let code = 'unknown', message = res.statusText;
    try { const b = (await res.json()) as { error?: { code?: string; message?: string } }; code = b.error?.code ?? code; message = b.error?.message ?? message; } catch { /* non-JSON error body */ }
    return new GraphError(res.status, code, message, res.headers.get('request-id') ?? undefined);
  }

  async function* paged<T>(path: string, init?: { headers?: Record<string, string> }): AsyncGenerator<T> {
    let next: string | undefined = path;
    while (next) {
      const page: Page<T> = await json<Page<T>>(next, init);
      for (const v of page.value ?? []) yield v;
      next = page['@odata.nextLink'];
    }
  }

  async function all<T>(path: string, init?: { headers?: Record<string, string> }, limit = 100_000): Promise<T[]> {
    const out: T[] = [];
    for await (const v of paged<T>(path, init)) { out.push(v); if (out.length >= limit) break; }
    return out;
  }

  /** One delta round. Pass the stored deltaLink to continue, or the initial delta path. The first request's query options are encoded in the links Graph returns. */
  async function deltaRound<T extends { id: string; '@removed'?: unknown }>(pathOrDeltaLink: string, init?: { headers?: Record<string, string> }): Promise<DeltaRound<T>> {
    const items: T[] = [], removedIds: string[] = [];
    let next: string | undefined = pathOrDeltaLink;
    while (next) {
      const res = await raw(next, init);
      if (res.status === 410) { await res.body?.cancel(); return { items: [], removedIds: [], deltaLink: null, resync: true }; }
      if (!res.ok) {
        const err = await toError(res);
        if (err.code === 'syncStateNotFound' || err.code === 'resyncRequired') return { items: [], removedIds: [], deltaLink: null, resync: true };
        throw err;
      }
      const page = (await res.json()) as Page<T>;
      for (const v of page.value ?? []) (v['@removed'] ? removedIds.push(v.id) : items.push(v));
      if (page['@odata.deltaLink']) return { items, removedIds, deltaLink: page['@odata.deltaLink'], resync: false };
      next = page['@odata.nextLink'];
    }
    return { items, removedIds, deltaLink: null, resync: false };
  }

  return {
    raw, json, paged, all, deltaRound,
    // ---- OneNote (Notes.Read; personal + work; delegated only; no Retry-After on 429 per docs) ----
    listNotebooks: () => all<Notebook>('/me/onenote/notebooks'),
    listSections: (notebookId: string) => all<Section>(`/me/onenote/notebooks/${encodeURIComponent(notebookId)}/sections`),
    listPages: (sectionId: string) => all<OneNotePage>(`/me/onenote/sections/${encodeURIComponent(sectionId)}/pages?$top=100&$orderby=lastModifiedDateTime desc`),
    async getPageHtml(pageId: string, o: { includeInk?: boolean } = {}): Promise<string> {
      const q = o.includeInk ? '?includeinkML=true' : ''; // includeinkML is community-documented only (Microsoft Q&A), NOT in the official reference
      const res = await raw(`/me/onenote/pages/${encodeURIComponent(pageId)}/content${q}`, { headers: { accept: 'text/html, multipart/related, */*' } });
      if (!res.ok) throw await toError(res);
      return await res.text();
    },
    /** OneNote HTML may carry www.onenote.com resource URLs; those are re-pointed at the Graph path so the bearer token never leaves graph.microsoft.com. */
    async getResource(url: string): Promise<{ bytes: Uint8Array; contentType: string }> {
      const id = /\/resources\/([^/]+)\/\$value/.exec(url)?.[1];
      const target = new URL(url, base.origin).origin === base.origin || !id ? url : `/me/onenote/resources/${id}/$value`;
      const res = await raw(target, { headers: { accept: '*/*' } });
      if (!res.ok) throw await toError(res);
      return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'application/octet-stream' };
    },
    // ---- Outlook mail (Mail.Read; personal + work) ----
    /** delta only supports $filter=receivedDateTime ge|gt and $orderby=receivedDateTime desc: category watching MUST be client-side on `categories`. */
    mailDeltaStart: (folderId: string, o: { select?: string[]; maxPageSize?: number } = {}) => ({
      path: `/me/mailFolders/${encodeURIComponent(folderId)}/messages/delta?$select=${(o.select ?? ['subject', 'receivedDateTime', 'categories', 'conversationId', 'internetMessageId']).join(',')}`,
      headers: { prefer: `odata.maxpagesize=${o.maxPageSize ?? 50}` } as Record<string, string>,
    }),
    mailDelta: (pathOrDeltaLink: string, headers?: Record<string, string>) => deltaRound<MailMessage>(pathOrDeltaLink, { headers }),
    /** Non-delta alternative for ONE category across the mailbox: server-side filter. */
    listMessagesByCategory: (category: string) => all<MailMessage>(`/me/messages?$filter=${encodeURIComponent(`categories/any(c:c eq '${category.replace(/'/g, "''")}')`)}&$select=subject,receivedDateTime,categories,internetMessageId&$top=50`),
    // ---- Teams chats (Chat.Read; WORK accounts only: personal accounts are 'Not supported' in the docs) ----
    listChats: () => all<Chat>('/me/chats?$top=50'),
    /** 48:notes is the self-chat thread id (Microsoft employee, Q&A 2022); NOT in the official reference. Returns state instead of throwing for the expected failure modes. */
    async getSelfChat(): Promise<{ state: 'ok'; chat: Chat } | { state: 'unavailable'; status: number; code: string }> {
      const res = await raw('/me/chats/48:notes');
      if (res.ok) return { state: 'ok', chat: (await res.json()) as Chat };
      const e = await toError(res);
      return { state: 'unavailable', status: e.status, code: e.code };
    },
    /** Newest-first only (ascending unsupported); filter + orderby must name the same property. */
    listChatMessagesSince: (chatId: string, sinceIso: string) =>
      all<ChatMessage>(`/me/chats/${encodeURIComponent(chatId)}/messages?$top=50&$orderby=lastModifiedDateTime desc&$filter=${encodeURIComponent(`lastModifiedDateTime gt ${sinceIso}`)}`),
  };
}

/** Pull resource URLs out of OneNote page HTML. Prefers the original image (data-fullres-src) over the optimised src; <object data=...> is a file. */
export function extractOneNoteResources(html: string): OneNoteResource[] {
  const out: OneNoteResource[] = [];
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const full = /data-fullres-src="([^"]+)"/i.exec(tag)?.[1];
    const src = /\ssrc="([^"]+)"/i.exec(tag)?.[1];
    const mime = /data-fullres-src-type="([^"]+)"/i.exec(tag)?.[1];
    const url = full ?? src;
    if (url) out.push({ url: url.replace(/&amp;/g, '&'), kind: 'image', fullRes: !!full, mimeType: mime });
  }
  for (const m of html.matchAll(/<object\b[^>]*\sdata="([^"]+)"[^>]*>/gi)) out.push({ url: m[1]!.replace(/&amp;/g, '&'), kind: 'file', fullRes: true });
  return out;
}
