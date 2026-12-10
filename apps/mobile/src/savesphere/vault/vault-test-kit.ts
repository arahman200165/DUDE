import { HubApiError } from '@dude-devtools/api-client';
import type { SaveSphereVaultItem, SaveSphereVaultItemSummary, SaveSphereVaultStatus } from '@dude-devtools/contracts/hub';
import type { VaultClipboard, VaultTimers } from './controller';
import type { VaultHubPort } from './hub-port';

/** Test support for the vault specs (Milestone 884): a fake clock with timers, a fake clipboard and a fake Hub with the real route semantics. No test framework import; never bundled. */

export const PASSWORD = 'correct horse battery staple';
export const WRONG = 'definitely-not-the-password';
export const PLAINTEXT_MARKER = 'PLAINTEXT-MARKER-7f3a9c';
export const TOKEN = 'dvt_TESTTOKEN_0123456789abcdef';

export function fakeClock(start = Date.parse('2026-12-06T10:00:00.000Z')): { now: () => number; timers: VaultTimers; advance: (ms: number) => void; pending: () => number } {
  let at = start;
  let next = 0;
  const pending = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => at,
    timers: {
      setTimeout: (run, ms) => { const handle = ++next; pending.set(handle, { at: at + ms, run }); return handle; },
      clearTimeout: (handle) => { pending.delete(handle as number); },
    },
    advance(ms) {
      const end = at + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        pending.delete(due[0]);
        at = Math.max(at, due[1].at);
        due[1].run();
      }
      at = end;
    },
    pending: () => pending.size,
  };
}

export const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => { setImmediate(resolve); }); };

export function fakeClipboard(): VaultClipboard & { value: string; readable: boolean; writes: string[] } {
  const board = {
    value: '', readable: true, writes: [] as string[],
    async write(text: string) { board.value = text; board.writes.push(text); return true; },
    async read() { return board.readable ? board.value : null; },
  };
  return board;
}

export interface FakeHubOptions {
  readonly now: () => number;
  readonly state?: SaveSphereVaultStatus['state'];
  readonly lifeMs?: number;
  readonly wrongBeforeLockout?: number;
}

const status = (state: SaveSphereVaultStatus['state'], items = 0): SaveSphereVaultStatus => ({ state, version: 1, createdAt: null, rotatedAt: null, items, trashed: 0, revisions: 0, idleTimeoutMs: 300000, autoLockAt: null });

/** A fake Hub whose vault routes behave like the real ones: the token must be live, a locked vault answers 409 `vault-locked`, six wrong passwords answer 423. */
export function fakeHub(options: FakeHubOptions) {
  const calls: { name: string; args: unknown[] }[] = [];
  const items = new Map<string, SaveSphereVaultItem>();
  const revisions = new Map<string, SaveSphereVaultItem[]>();
  const stamp = (): string => new Date(options.now()).toISOString();
  let vaultState: SaveSphereVaultStatus['state'] = options.state ?? 'locked';
  let live: { token: string; expiresAt: number } | null = null;
  let wrong = 0;
  let minted = 0;
  const summary = (item: SaveSphereVaultItem): SaveSphereVaultItemSummary => ({ id: item.id, type: item.type, title: item.title, revision: item.revision, createdAt: item.createdAt, updatedAt: item.updatedAt, trashedAt: item.trashedAt });
  const record = (name: string, ...args: unknown[]): void => { calls.push({ name, args }); };
  const guard = (token: string): void => {
    if (live === null || token !== live.token || options.now() >= live.expiresAt) throw new HubApiError(401, 'unauthorized', 'The token is not valid.');
  };
  const open = (token: string): void => {
    guard(token);
    if (vaultState !== 'unlocked') throw new HubApiError(409, 'conflict', 'The vault is locked.', 'vault-locked');
  };
  const state = {
    calls, items,
    seed(item: Partial<SaveSphereVaultItem> & Pick<SaveSphereVaultItem, 'id' | 'type' | 'title' | 'fields'>): SaveSphereVaultItem {
      const full: SaveSphereVaultItem = { revision: 1, createdAt: stamp(), updatedAt: stamp(), trashedAt: null, ...item };
      items.set(full.id, full);
      return full;
    },
    /** The Hub's own idle lock, or another client pressing Lock. */
    lockOnHub(): void { vaultState = 'locked'; },
    revokeToken(): void { live = null; },
    get minted(): number { return minted; },
    get vaultState(): SaveSphereVaultStatus['state'] { return vaultState; },
    setUnreachable: false,
  };
  const reach = (): void => { if (state.setUnreachable) throw new TypeError('Network request failed'); };
  const port: VaultHubPort = {
    async probe() { record('probe'); reach(); },
    async mintToken(password) {
      record('mintToken', password);
      reach();
      if ((options.wrongBeforeLockout ?? 6) <= wrong) throw new HubApiError(423, 'locked', 'Too many attempts.');
      if (password !== PASSWORD) { wrong += 1; throw new HubApiError(403, 'forbidden', 'The password is not correct.'); }
      wrong = 0;
      minted += 1;
      const expiresAt = options.now() + (options.lifeMs ?? 600_000);
      live = { token: TOKEN, expiresAt };
      return { token: TOKEN, scope: 'vault', expiresAt: new Date(expiresAt).toISOString(), unlockUntil: new Date(Math.min(expiresAt, options.now() + 300_000)).toISOString() };
    },
    async status(token) { record('status', token); reach(); guard(token); return status(vaultState, items.size); },
    async unlock(token) { record('unlock', token); reach(); guard(token); if (vaultState === 'none' || vaultState === 'recovery-required') throw new HubApiError(409, 'conflict', 'x', 'recovery-required'); vaultState = 'unlocked'; return status('unlocked', items.size); },
    async lock(token) { record('lock', token); reach(); guard(token); const was = vaultState === 'unlocked'; vaultState = 'locked'; return { wasUnlocked: was, status: status('locked', items.size) }; },
    async listItems(token, listOptions) { record('listItems', token, listOptions); reach(); open(token); return { items: [...items.values()].filter((item) => (item.trashedAt !== null) === (listOptions?.trashed === true)).map(summary) }; },
    async getItem(token, id) { record('getItem', token, id); reach(); open(token); const item = items.get(id); if (item === undefined) throw new HubApiError(404, 'not-found', 'x', 'not-found'); return item; },
    async createItem(token, body) {
      record('createItem', token, body); reach(); open(token);
      const id = `item-${items.size + 1}`;
      return state.seed({ id, type: body.type, title: body.title, fields: { ...(body.fields ?? {}) } });
    },
    async updateItem(token, id, body) {
      record('updateItem', token, id, body); reach(); open(token);
      const item = items.get(id);
      if (item === undefined) throw new HubApiError(404, 'not-found', 'x', 'not-found');
      const superseded = body.basedOnRevision !== undefined && body.basedOnRevision !== item.revision;
      revisions.set(id, [...(revisions.get(id) ?? []), item]);
      const next: SaveSphereVaultItem = { ...item, title: body.title ?? item.title, fields: { ...item.fields, ...(body.fields ?? {}) }, revision: item.revision + 1, updatedAt: stamp() };
      items.set(id, next);
      return { item: next, superseded };
    },
    async trashItem(token, id) { record('trashItem', token, id); reach(); open(token); const item = items.get(id)!; const next = { ...item, trashedAt: stamp() }; items.set(id, next); return summary(next); },
    async restoreItem(token, id) { record('restoreItem', token, id); reach(); open(token); const item = items.get(id)!; const next = { ...item, trashedAt: null }; items.set(id, next); return summary(next); },
    async listRevisions(token, id) { record('listRevisions', token, id); reach(); open(token); return { revisions: (revisions.get(id) ?? []).map((item) => ({ revision: item.revision, createdAt: item.updatedAt })) }; },
    async getRevision(token, id, revision) { record('getRevision', token, id, revision); reach(); open(token); const found = (revisions.get(id) ?? []).find((item) => item.revision === revision); if (found === undefined) throw new HubApiError(404, 'not-found', 'x', 'not-found'); return found; },
    async search(token, query) { record('search', token, query); reach(); open(token); return { items: [...items.values()].filter((item) => item.title.toLowerCase().includes(query.toLowerCase())).map(summary) }; },
    async copyField(token, id, field) { record('copyField', token, id, field); reach(); open(token); const item = items.get(id); const value = item?.fields[field]; if (value === undefined) throw new HubApiError(404, 'not-found', 'x', 'not-found'); return { value }; },
  };
  return { port, state };
}
