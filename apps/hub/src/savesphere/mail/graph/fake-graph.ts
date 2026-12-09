import { GRAPH_CONSUMER_TENANT_ID } from '@dude/contracts/hub';

/**
 * Spec-only stand-in for the Microsoft identity platform token endpoint and the Microsoft Graph REST API (32-SS3, Milestone 908): one in-memory mailbox and Teams self-chat behind an injectable `fetch`, so no spec
 * touches the network. It records EVERY request (method, host, path), which is how the specs prove the connector only ever issues `GET` to Graph, it ROTATES the refresh token on every refresh (the old one stops
 * working, as the connector must persist the new one), and it can fail on demand (a status per path prefix, an admin-consent refusal, an expired delta position, a revoked grant).
 * Never imported by production code.
 */
export const FAKE_GRAPH_ACCESS_MARKER = 'EwB-ACCESS-MARKER';
export const FAKE_GRAPH_REFRESH_TOKEN = 'M.C500_REFRESH-MARKER-0';
export const FAKE_WORK_TENANT = '11111111-2222-3333-4444-555555555555';
export const FAKE_OBJECT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
export const GRAPH_HOST = 'graph.microsoft.com';
export const LOGIN_HOST = 'login.microsoftonline.com';
export const FAKE_CHAT_ID = '19:self-notes-chat@unq.gbl.spaces';

export interface FakeGraphRequest { method: string; host: string; path: string; query: URLSearchParams; body: string | null; authorization: string | null }
export interface FakeGraphMessage {
  id: string; folderId: string; raw: Uint8Array; received: string; modified: string; categories: string[]; isDraft: boolean; ver: number; removed: boolean;
}
export interface FakeChatMessage { id: string; created: string; modified: string; content: string; contentType: 'text' | 'html'; messageType: string; deleted: boolean }
interface FakeFolder { id: string; name: string; parent: string | null; wellKnown?: string }
export interface FakeFailure { status: number; headers?: Record<string, string>; body?: unknown }

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const b64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export class FakeGraph {
  readonly requests: FakeGraphRequest[] = [];
  email = 'owner@example.test';
  /** The tenant the id token names; the consumer tenant makes the account personal. */
  tenantId = FAKE_WORK_TENANT;
  objectId = FAKE_OBJECT_ID;
  meId = 'me-user-0001';
  readonly folders: FakeFolder[] = [
    { id: 'AAMk-inbox', name: 'Inbox', parent: null, wellKnown: 'inbox' },
    { id: 'AAMk-archive', name: 'Archive', parent: null },
    { id: 'AAMk-receipts', name: 'Receipts', parent: 'AAMk-archive' },
  ];
  readonly messages = new Map<string, FakeGraphMessage>();
  readonly chatMessages: FakeChatMessage[] = [];
  /** Where the Teams self-chat is found: `48:notes`, only through the member list, or not at all. */
  chat: 'notes' | 'members' | 'none' = 'notes';
  /** Messages per page of every list (so a spec can force paging). */
  pageSize = 100;
  /** Delta tokens below this version are gone (Graph answers 410 `syncStateNotFound`). */
  minDeltaVersion = 0;
  /** Scopes the code exchange reports; `undefined` echoes the requested ones (minus `Chat.Read` when `grantChat` is false). */
  grantedScope: string | undefined = undefined;
  grantChat = true;
  returnRefreshToken = true;
  /** The token endpoint refuses the code exchange with this AADSTS code (65001 = admin consent required). */
  exchangeRefusal: { error: string; codes: number[]; description?: string } | null = null;
  /** `path prefix -> failures` consumed one per matching request (a status of 0 is a network error). Graph paths exclude `/v1.0`; the token endpoint's include the authority. */
  readonly failures = new Map<string, FakeFailure[]>();
  private readonly validRefresh = new Set<string>();
  private refreshCounter = 0;
  private accessCounter = 0;
  private versionCounter = 0;
  private idCounter = 0;
  /** Starts at the capture fixture's clock, so every tick is later than the moment a spec links. */
  clock = Date.parse('2026-10-31T00:00:00Z');
  readonly issuedAccessTokens: string[] = [];
  readonly issuedRefreshTokens: string[] = [];

  /** Strictly increasing ISO time (one second apart), so high-water marks order. */
  tick(): string { this.clock += 1000; return new Date(this.clock).toISOString().replace('.000Z', 'Z'); }
  newId(prefix = 'AAMk-msg'): string { this.idCounter += 1; return `${prefix}-${this.idCounter.toString(16).padStart(4, '0')}`; }
  get version(): number { return this.versionCounter; }

  /** A message arrives in a folder (default the Inbox). */
  addMessage(input: { raw: Uint8Array; folderId?: string; id?: string; categories?: string[]; isDraft?: boolean; received?: string }): FakeGraphMessage {
    const at = this.tick();
    const message: FakeGraphMessage = {
      id: input.id ?? this.newId(), folderId: input.folderId ?? 'AAMk-inbox', raw: input.raw, received: input.received ?? at, modified: at, categories: [...(input.categories ?? [])], isDraft: input.isDraft === true,
      ver: (this.versionCounter += 1), removed: false,
    };
    this.messages.set(message.id, message);
    return message;
  }

  /** The owner changes a message (a category, a move): its last-modified time and delta version move, its receivedDateTime does not. */
  touch(id: string, change: { addCategory?: string; folderId?: string }): void {
    const message = this.messages.get(id)!;
    if (change.addCategory !== undefined && !message.categories.includes(change.addCategory)) message.categories.push(change.addCategory);
    if (change.folderId !== undefined) message.folderId = change.folderId;
    message.modified = this.tick();
    message.ver = (this.versionCounter += 1);
  }

  remove(id: string): void {
    const message = this.messages.get(id)!;
    message.removed = true;
    message.modified = this.tick();
    message.ver = (this.versionCounter += 1);
  }

  addChatMessage(content: string, options: { html?: boolean; id?: string; messageType?: string; deleted?: boolean; modified?: string } = {}): FakeChatMessage {
    const at = options.modified ?? this.tick();
    const message: FakeChatMessage = {
      id: options.id ?? `${Date.parse(at)}`, created: at, modified: at, content, contentType: options.html === true ? 'html' : 'text', messageType: options.messageType ?? 'message', deleted: options.deleted === true,
    };
    this.chatMessages.push(message);
    return message;
  }

  editChatMessage(id: string, content: string): void {
    const message = this.chatMessages.find((m) => m.id === id)!;
    message.content = content;
    message.modified = this.tick();
  }

  /** Graph forgets every delta position issued so far (the next delta request with an old token is a 410); tokens issued from now on are valid. */
  expireDelta(): void { this.versionCounter += 1; this.minDeltaVersion = this.versionCounter; }

  /** Makes the next refresh token the only valid one, as after a rotation (used to test a revoked grant: pass nothing and every refresh fails). */
  revokeAll(): void { this.validRefresh.clear(); }

  requestsTo(host: string): FakeGraphRequest[] { return this.requests.filter((r) => r.host === host); }
  graphRequests(): FakeGraphRequest[] { return this.requestsTo(GRAPH_HOST); }

  private take(path: string): FakeFailure | undefined {
    for (const [prefix, queue] of this.failures) if (path.startsWith(prefix) && queue.length > 0) return queue.shift();
    return undefined;
  }

  private inFolder(folderId: string): string {
    return this.folders.find((f) => f.wellKnown === folderId.toLowerCase())?.id ?? folderId;
  }

  private newAccess(): string {
    this.accessCounter += 1;
    const token = `${FAKE_GRAPH_ACCESS_MARKER}-${this.accessCounter}`;
    this.issuedAccessTokens.push(token);
    return token;
  }

  private newRefresh(): string {
    const token = `${FAKE_GRAPH_REFRESH_TOKEN.slice(0, -1)}${this.refreshCounter}`;
    this.refreshCounter += 1;
    this.validRefresh.add(token);
    this.issuedRefreshTokens.push(token);
    return token;
  }

  private idToken(): string {
    return `${b64url({ alg: 'none' })}.${b64url({ tid: this.tenantId, oid: this.objectId, preferred_username: this.email })}.sig`;
  }

  private token(form: URLSearchParams): Response {
    const grant = form.get('grant_type');
    if (grant === 'authorization_code') {
      if (this.exchangeRefusal !== null) {
        return json(400, {
          error: this.exchangeRefusal.error, error_codes: this.exchangeRefusal.codes,
          error_description: this.exchangeRefusal.description ?? `AADSTS${this.exchangeRefusal.codes[0] ?? 0}: refused. Trace ID: 0000 Correlation ID: 1111`,
        });
      }
      if (form.get('code') !== 'code-ok' || form.get('code_verifier') === null || form.get('client_secret') !== null) return json(400, { error: 'invalid_grant', error_codes: [70000] });
      const requested = (form.get('scope') ?? '').split(' ').filter((s) => s.length > 0).filter((s) => this.grantChat || s !== 'Chat.Read');
      return json(200, {
        token_type: 'Bearer', scope: this.grantedScope ?? requested.join(' '), access_token: this.newAccess(), ...(this.returnRefreshToken ? { refresh_token: this.newRefresh() } : {}), id_token: this.idToken(), expires_in: 3599,
      });
    }
    if (grant === 'refresh_token') {
      const given = form.get('refresh_token') ?? '';
      if (!this.validRefresh.has(given)) return json(400, { error: 'invalid_grant', error_codes: [70000], error_description: 'AADSTS70000: expired or revoked.' });
      this.validRefresh.delete(given); // rotation: the old token is spent
      return json(200, { token_type: 'Bearer', scope: 'Mail.Read User.Read', access_token: this.newAccess(), refresh_token: this.newRefresh(), expires_in: 3599 });
    }
    return json(400, { error: 'unsupported_grant_type' });
  }

  private mailJson(m: FakeGraphMessage): Record<string, unknown> {
    return { id: m.id, receivedDateTime: m.received, lastModifiedDateTime: m.modified, categories: m.categories, isDraft: m.isDraft };
  }

  private page(url: URL, items: unknown[]): { value: unknown[]; link: string | null } {
    const skip = Number(url.searchParams.get('$skip') ?? '0');
    const top = Math.min(this.pageSize, Number(url.searchParams.get('$top') ?? '1000') || 1000);
    const slice = items.slice(skip, skip + top);
    if (skip + top >= items.length) return { value: slice, link: null };
    const next = new URL(url.href);
    next.searchParams.set('$skip', String(skip + top));
    return { value: slice, link: next.href };
  }

  private deltaResponse(url: URL, folderId: string): Response {
    const folder = this.inFolder(folderId);
    if (!this.folders.some((f) => f.id === folder)) return json(404, { error: { code: 'ErrorInvalidIdMalformed', message: 'folder gone' } });
    const deltaToken = url.searchParams.get('$deltatoken');
    let list: FakeGraphMessage[];
    const entries = (items: FakeGraphMessage[]): unknown[] => items.map((m) => (m.removed ? { id: m.id, '@removed': { reason: 'deleted' } } : this.mailJson(m)));
    if (deltaToken !== null) {
      const from = Number(deltaToken);
      if (!Number.isFinite(from) || from < this.minDeltaVersion) return json(410, { error: { code: 'syncStateNotFound', message: 'delta token expired' } });
      list = [...this.messages.values()].filter((m) => m.folderId === folder && m.ver > from).sort((a, b) => a.ver - b.ver);
    } else {
      const since = /receivedDateTime ge (\S+)/.exec(url.searchParams.get('$filter') ?? '')?.[1];
      list = [...this.messages.values()].filter((m) => m.folderId === folder && !m.removed && (since === undefined || m.received >= since)).sort((a, b) => (a.received < b.received ? -1 : a.received > b.received ? 1 : a.ver - b.ver));
    }
    const { value, link } = this.page(url, entries(list));
    if (link !== null) return json(200, { value, '@odata.nextLink': link });
    const finalLink = new URL(url.href);
    finalLink.searchParams.delete('$skip');
    finalLink.searchParams.delete('$filter');
    finalLink.searchParams.set('$deltatoken', String(this.versionCounter));
    return json(200, { value, '@odata.deltaLink': finalLink.href });
  }

  private api(method: string, url: URL, authorization: string | null): Response {
    const path = url.pathname.replace(/^\/v1\.0/, '');
    const failure = this.take(path);
    if (failure !== undefined) {
      if (failure.status === 0) throw new TypeError('network down');
      return json(failure.status, failure.body ?? { error: { code: 'fail', message: 'injected' } }, failure.headers);
    }
    if (authorization === null || !authorization.startsWith(`Bearer ${FAKE_GRAPH_ACCESS_MARKER}`)) return json(401, { error: { code: 'InvalidAuthenticationToken', message: 'bad token' } });
    if (method !== 'GET') return json(405, { error: { code: 'methodNotAllowed', message: 'the fake accepts GET only' } });
    const segs = path.split('/').filter((s) => s.length > 0).map((s) => decodeURIComponent(s));
    if (segs[0] !== 'me') return json(404, { error: { code: 'NotFound', message: 'x' } });
    if (segs.length === 1) return json(200, { id: this.meId, mail: this.email, userPrincipalName: this.email });

    const folderJson = (f: FakeFolder): Record<string, unknown> => ({
      id: f.id, displayName: f.name, parentFolderId: f.parent ?? 'AAMk-root', totalItemCount: [...this.messages.values()].filter((m) => m.folderId === f.id && !m.removed).length,
      childFolderCount: this.folders.filter((c) => c.parent === f.id).length,
    });
    if (segs[1] === 'mailFolders') {
      if (segs.length === 2) return json(200, { value: this.folders.filter((f) => f.parent === null).map(folderJson) });
      const folder = this.folders.find((f) => f.id === this.inFolder(segs[2]!));
      if (folder === undefined) return json(404, { error: { code: 'ErrorItemNotFound', message: 'no folder' } });
      if (segs.length === 3) return json(200, folderJson(folder));
      if (segs[3] === 'childFolders') return json(200, { value: this.folders.filter((f) => f.parent === folder.id).map(folderJson) });
      if (segs[3] === 'messages' && segs[4] === 'delta') return this.deltaResponse(url, folder.id);
    }
    if (segs[1] === 'messages') {
      if (segs.length === 2) {
        const filter = url.searchParams.get('$filter') ?? '';
        const from = /lastModifiedDateTime ge (\S+)/.exec(filter)?.[1];
        const category = /categories\/any\(c:c eq '((?:[^']|'')*)'\)/.exec(filter)?.[1]?.replace(/''/g, "'");
        const list = [...this.messages.values()].filter((m) => !m.removed && (from === undefined || m.modified >= from) && (category === undefined || m.categories.includes(category)))
          .sort((a, b) => (a.modified < b.modified ? -1 : a.modified > b.modified ? 1 : a.ver - b.ver));
        const { value, link } = this.page(url, list.map((m) => this.mailJson(m)));
        return json(200, { value, ...(link === null ? {} : { '@odata.nextLink': link }) });
      }
      const message = this.messages.get(segs[2]!);
      if (message === undefined || message.removed) return json(404, { error: { code: 'ErrorItemNotFound', message: 'gone' } });
      if (segs[3] === '$value') return new Response(Buffer.from(message.raw), { status: 200, headers: { 'content-type': 'message/rfc822' } });
    }
    if (segs[1] === 'chats') {
      const selfChat = { id: FAKE_CHAT_ID, chatType: 'oneOnOne' };
      if (segs.length === 3 && segs[2] === '48:notes') return this.chat === 'notes' ? json(200, selfChat) : json(404, { error: { code: 'NotFound', message: 'no notes chat' } });
      if (segs.length === 2) {
        const others = { id: '19:other@unq.gbl.spaces', chatType: 'oneOnOne', members: [{ userId: this.meId }, { userId: 'someone-else' }] };
        const self = { ...selfChat, members: [{ userId: this.meId }] };
        return json(200, { value: this.chat === 'members' ? [others, self] : [others] });
      }
      if (segs[3] === 'messages' && segs[2] === FAKE_CHAT_ID && this.chat !== 'none') {
        const since = /lastModifiedDateTime gt (\S+)/.exec(url.searchParams.get('$filter') ?? '')?.[1];
        const list = this.chatMessages.filter((m) => since === undefined || m.modified > since).sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0));
        const { value, link } = this.page(url, list.map((m) => ({
          id: m.id, createdDateTime: m.created, lastModifiedDateTime: m.modified, messageType: m.messageType, deletedDateTime: m.deleted ? m.modified : null, body: { contentType: m.contentType, content: m.content },
        })));
        return json(200, { value, ...(link === null ? {} : { '@odata.nextLink': link }) });
      }
    }
    return json(404, { error: { code: 'NotFound', message: 'the fake does not know this path' } });
  }

  readonly fetch = (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : null;
    const headers = new Headers(init?.headers);
    this.requests.push({ method, host: url.host, path: url.pathname, query: url.searchParams, body, authorization: headers.get('authorization') });
    try {
      if (url.host === LOGIN_HOST) {
        const failure = this.take(url.pathname);
        if (failure !== undefined) {
          if (failure.status === 0) return Promise.reject(new TypeError('network down'));
          return Promise.resolve(json(failure.status, failure.body ?? { error: 'temporarily_unavailable' }, failure.headers));
        }
        return Promise.resolve(this.token(new URLSearchParams(body ?? '')));
      }
      if (url.host === GRAPH_HOST) return Promise.resolve(this.api(method, url, headers.get('authorization')));
      return Promise.resolve(json(404, { error: 'unknown host' }));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new TypeError('network down'));
    }
  };
}

export const CONSUMER_TENANT = GRAPH_CONSUMER_TENANT_ID;
