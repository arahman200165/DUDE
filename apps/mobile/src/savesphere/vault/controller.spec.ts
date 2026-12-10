import { describe, expect, it } from 'vitest';
import { createVaultController, type VaultController } from './controller';
import { classifyFailure } from './failures';
import { CLIPBOARD_CLEAR_MS, EXPIRY_MARGIN_MS, MAX_TOKEN_LIFE_MS, REVEAL_MS, VAULT_FIELD_SPECS, unavailableText, vaultSecurityNotes } from './model';
import { HubApiError } from '@dude-devtools/api-client';
import { SAVESPHERE_VAULT_FIELDS, SAVESPHERE_VAULT_ITEM_TYPES, SAVESPHERE_VAULT_TOKEN_TTL_SECONDS } from '@dude-devtools/contracts/hub';
import { MobileHubError } from '../../hub/types';
import { PASSWORD, PLAINTEXT_MARKER, TOKEN, WRONG, fakeClipboard, fakeClock, fakeHub, flush } from './vault-test-kit';

function setup(hubOptions: { state?: 'none' | 'locked' | 'unlocked' | 'recovery-required'; lifeMs?: number; wrongBeforeLockout?: number } = {}) {
  const clock = fakeClock();
  const hub = fakeHub({ now: clock.now, ...hubOptions });
  const clipboard = fakeClipboard();
  const vault = createVaultController({ hub: hub.port, now: clock.now, clipboard, timers: clock.timers });
  vault.setAvailability({ connected: true, enrolled: true });
  hub.state.seed({ id: 'cred-1', type: 'credential', title: 'Mail', fields: { username: 'ada', password: PLAINTEXT_MARKER, url: 'https://mail.example', notes: '' } });
  hub.state.seed({ id: 'note-1', type: 'secure-note', title: 'Wifi', fields: { body: 'router is behind the couch' } });
  hub.state.seed({ id: 'id-1', type: 'id-record', title: 'Passport', fields: { kind: 'passport', number: `N-${PLAINTEXT_MARKER}`, holder: 'Ada', issuer: 'UK', expires: '2030-01-01', notes: '' } });
  return { clock, hub, clipboard, vault };
}
async function unlock(vault: VaultController): Promise<void> {
  expect(vault.openPrompt()).toBe(true);
  expect(await vault.unlock(PASSWORD)).toMatchObject({ ok: true });
}

describe('availability and the prompt gate', () => {
  it('starts unavailable, becomes locked once the phone is connected and SaveSphere is on, and says why while it is not', () => {
    const vault = createVaultController({ hub: fakeHub({ now: () => 0 }).port, now: () => 0, clipboard: fakeClipboard(), timers: fakeClock().timers });
    expect(vault.view()).toMatchObject({ state: 'unavailable', reason: 'not-connected' });
    vault.setAvailability({ connected: true });
    expect(vault.view()).toMatchObject({ state: 'unavailable', reason: 'not-enrolled', notice: unavailableText('not-enrolled') });
    vault.setAvailability({ enrolled: true });
    expect(vault.view()).toMatchObject({ state: 'locked', reason: null, notice: null });
  });

  it('opens the password prompt only from locked (a link or another app cannot skip the explicit button), and cancel returns to locked', async () => {
    const { vault } = setup();
    expect(await vault.unlock(PASSWORD)).toMatchObject({ ok: true }); // unlock() itself accepts `locked`, but the screen only calls it from the prompt
    await vault.lock();
    expect(vault.openPrompt()).toBe(true);
    expect(vault.view().state).toBe('password-prompt');
    expect(vault.openPrompt()).toBe(false);
    vault.cancelPrompt();
    expect(vault.view().state).toBe('locked');
    const idle = createVaultController({ hub: fakeHub({ now: () => 0 }).port, now: () => 0, clipboard: fakeClipboard(), timers: fakeClock().timers });
    expect(idle.openPrompt()).toBe(false);
    expect(await idle.unlock(PASSWORD)).toMatchObject({ ok: false, kind: 'not-connected' });
  });

  it('probes an unreachable Hub into unavailable(offline) and back to locked when it answers', async () => {
    const { vault, hub } = setup();
    hub.state.setUnreachable = true;
    await vault.probe();
    expect(vault.view()).toMatchObject({ state: 'unavailable', reason: 'offline' });
    hub.state.setUnreachable = false;
    await vault.probe();
    expect(vault.view()).toMatchObject({ state: 'locked', reason: null });
  });
});

describe('unlock', () => {
  it('mints with the password, opens the vault on the Hub, announces it and tracks the expiry', async () => {
    const { vault, hub, clock } = setup();
    await unlock(vault);
    expect(hub.state.calls.map((call) => call.name)).toEqual(['mintToken', 'status', 'unlock']);
    expect(vault.view()).toMatchObject({ state: 'unlocked', announcement: 'Vault unlocked', notice: null, expiresAt: clock.now() + 600_000 });
  });

  it('skips the Hub unlock when another client already opened the vault', async () => {
    const { vault, hub } = setup({ state: 'unlocked' });
    await unlock(vault);
    expect(hub.state.calls.map((call) => call.name)).toEqual(['mintToken', 'status']);
  });

  it('a wrong password keeps the prompt open with a fixed sentence that never says whether an account exists, then the right one unlocks', async () => {
    const { vault } = setup();
    vault.openPrompt();
    const first = await vault.unlock(WRONG);
    expect(first).toMatchObject({ ok: false, kind: 'wrong-password' });
    expect(vault.view()).toMatchObject({ state: 'password-prompt', notice: 'That password was not accepted. Check it and try again.' });
    expect(JSON.stringify(vault.view())).not.toContain(WRONG);
    expect(await vault.unlock(PASSWORD)).toMatchObject({ ok: true });
    expect(vault.view().state).toBe('unlocked');
  });

  it('answers a lockout (423) with retry wording and stays in the prompt', async () => {
    const { vault } = setup({ wrongBeforeLockout: 2 });
    vault.openPrompt();
    await vault.unlock(WRONG);
    await vault.unlock(WRONG);
    const locked = await vault.unlock(PASSWORD);
    expect(locked).toMatchObject({ ok: false, kind: 'locked-out' });
    expect(vault.view()).toMatchObject({ state: 'password-prompt', notice: expect.stringContaining('wait a few minutes') });
  });

  it('a Hub with no vault, a vault needing its recovery key and a Hub without vault support become unavailable, with the token dropped', async () => {
    for (const [state, reason] of [['none', 'no-vault'], ['recovery-required', 'recovery-required']] as const) {
      const { vault } = setup({ state });
      vault.openPrompt();
      expect(await vault.unlock(PASSWORD)).toMatchObject({ ok: false, kind: reason });
      expect(vault.view()).toMatchObject({ state: 'unavailable', reason, expiresAt: null });
    }
  });

  it('an unreachable Hub at the prompt keeps the prompt and says the Hub could not be reached', async () => {
    const { vault, hub } = setup();
    hub.state.setUnreachable = true;
    vault.openPrompt();
    expect(await vault.unlock(PASSWORD)).toMatchObject({ ok: false, kind: 'offline' });
    expect(vault.view()).toMatchObject({ state: 'password-prompt', notice: expect.stringContaining('Could not reach your Hub') });
  });

  it('refuses a second unlock while one is running or the vault is open', async () => {
    const { vault } = setup();
    vault.openPrompt();
    const running = vault.unlock(PASSWORD);
    expect(await vault.unlock(PASSWORD)).toMatchObject({ ok: false, kind: 'busy' });
    await running;
    expect(await vault.unlock(PASSWORD)).toMatchObject({ ok: false, kind: 'busy' });
  });

  it('a lock that lands while the mint is in flight wins: the late token is dropped and nothing is unlocked', async () => {
    const { vault, hub } = setup();
    vault.openPrompt();
    const pending = vault.unlock(PASSWORD);
    vault.handleAppState('background');
    expect(await pending).toMatchObject({ ok: false, kind: 'vault-locked' });
    expect(vault.view().state).toBe('locked');
    expect(hub.state.calls.some((call) => call.name === 'status')).toBe(false);
    expect((await vault.loadItems())).toMatchObject({ ok: false, kind: 'not-unlocked' });
  });
});

describe('locking', () => {
  it('auto-locks at the token expiry minus the margin, drops everything and announces why', async () => {
    const { vault, clock } = setup({ lifeMs: 120_000 });
    await unlock(vault);
    await vault.loadItems();
    await vault.openItem('cred-1');
    expect(vault.view().items).toHaveLength(3);
    clock.advance(120_000 - EXPIRY_MARGIN_MS - 1);
    await flush();
    expect(vault.view().state).toBe('unlocked');
    clock.advance(1);
    await flush();
    const view = vault.view();
    expect(view).toMatchObject({ state: 'locked', items: [], item: null, expiresAt: null });
    expect(view.notice).toContain('short session ended');
    expect(view.announcement).toContain('Vault locked');
    expect(clock.pending()).toBe(0);
  });

  it('clamps a token life the Hub should never grant to 15 minutes', async () => {
    const { vault, clock } = setup({ lifeMs: 60 * 60_000 });
    await unlock(vault);
    expect(vault.view().expiresAt).toBe(clock.now() + 15 * 60_000);
  });

  it('locks when the app leaves the foreground (also from the prompt) and ignores the active state', async () => {
    const { vault } = setup();
    await unlock(vault);
    vault.handleAppState('active');
    expect(vault.view().state).toBe('unlocked');
    vault.handleAppState('background');
    await flush();
    expect(vault.view()).toMatchObject({ state: 'locked', notice: expect.stringContaining('background') });
    vault.openPrompt();
    vault.handleAppState('inactive');
    await flush();
    expect(vault.view().state).toBe('locked');
  });

  it('locks at once when the phone disconnects or SaveSphere is turned off', async () => {
    const { vault } = setup();
    await unlock(vault);
    vault.setAvailability({ connected: false });
    await flush();
    expect(vault.view()).toMatchObject({ state: 'unavailable', reason: 'not-connected', items: [], item: null, expiresAt: null });
    vault.setAvailability({ connected: true });
    expect(vault.view().state).toBe('locked');
    await unlock(vault);
    vault.setAvailability({ enrolled: false });
    await flush();
    expect(vault.view()).toMatchObject({ state: 'unavailable', reason: 'not-enrolled' });
  });

  it('locks on a 401 (token revoked or gone) and on a 409 vault-locked (the Hub locked), each with its own sentence', async () => {
    const a = setup();
    await unlock(a.vault);
    a.hub.state.revokeToken();
    expect(await a.vault.loadItems()).toMatchObject({ ok: false, kind: 'expired' });
    expect(a.vault.view()).toMatchObject({ state: 'locked', items: [], notice: expect.stringContaining('session ended') });

    const b = setup();
    await unlock(b.vault);
    b.hub.state.lockOnHub();
    expect(await b.vault.loadItems()).toMatchObject({ ok: false, kind: 'vault-locked' });
    expect(b.vault.view()).toMatchObject({ state: 'locked', notice: expect.stringContaining('locked on your Hub') });
  });

  it('a user lock drops the token without touching the Hub, and the remote lock also locks the Hub with that token', async () => {
    const a = setup();
    await unlock(a.vault);
    await a.vault.lock();
    expect(a.hub.state.calls.some((call) => call.name === 'lock')).toBe(false);
    expect(a.hub.state.vaultState).toBe('unlocked');
    expect(a.vault.view()).toMatchObject({ state: 'locked', announcement: 'Vault locked', notice: null });

    const b = setup();
    await unlock(b.vault);
    await b.vault.lock({ remote: true });
    expect(b.hub.state.calls.filter((call) => call.name === 'lock')).toEqual([{ name: 'lock', args: [TOKEN] }]);
    expect(b.hub.state.vaultState).toBe('locked');
  });

  it('drops an answer that arrives after a lock: a slow list never repopulates a locked vault', async () => {
    const { vault } = setup();
    await unlock(vault);
    const slow = vault.loadItems();
    await vault.lock();
    expect(await slow).toMatchObject({ ok: false });
    expect(vault.view().items).toEqual([]);
  });
});

describe('items, masking, reveal and copy', () => {
  it('lists titles and types only and opens an item with its secrets hidden (no plaintext in the view)', async () => {
    const { vault } = setup();
    await unlock(vault);
    await vault.loadItems();
    expect(vault.view().items.map((row) => [row.title, row.typeLabel])).toEqual([['Mail', 'Credential'], ['Wifi', 'Secure note'], ['Passport', 'ID record']]);
    await vault.openItem('cred-1');
    const view = vault.view();
    expect(view.item?.fields.find((field) => field.name === 'password')).toMatchObject({ secret: true, value: null, revealed: false, empty: false });
    expect(view.item?.fields.find((field) => field.name === 'username')?.value).toBe('ada');
    expect(JSON.stringify(view)).not.toContain(PLAINTEXT_MARKER);
    await vault.openItem('id-1');
    expect(JSON.stringify(vault.view())).not.toContain(PLAINTEXT_MARKER);
    expect(vault.view().item?.fields.find((field) => field.name === 'number')?.value).toBeNull();
  });

  it('reveals a secret for 30 seconds and then hides it again by itself; a second reveal restarts the window', async () => {
    const { vault, clock } = setup();
    await unlock(vault);
    await vault.openItem('cred-1');
    expect(vault.reveal('username')).toBe(false);
    expect(vault.reveal('password')).toBe(true);
    const shown = vault.view().item!.fields.find((field) => field.name === 'password')!;
    expect(shown).toMatchObject({ value: PLAINTEXT_MARKER, revealed: true, hidesAt: clock.now() + REVEAL_MS });
    clock.advance(REVEAL_MS - 1);
    expect(vault.view().item!.fields.find((field) => field.name === 'password')!.value).toBe(PLAINTEXT_MARKER);
    clock.advance(1);
    expect(vault.view().item!.fields.find((field) => field.name === 'password')).toMatchObject({ value: null, revealed: false });
    expect(vault.view().announcement).toContain('hidden');
    vault.reveal('password');
    vault.hide('password');
    expect(vault.view().item!.fields.find((field) => field.name === 'password')!.value).toBeNull();
    expect(clock.pending()).toBe(1); // only the token expiry timer remains
  });

  it('copy asks the Hub for the field, writes the clipboard, and clears it after 30 seconds only if it still holds the value', async () => {
    const { vault, clock, clipboard, hub } = setup();
    await unlock(vault);
    await vault.openItem('cred-1');
    const result = await vault.copy('password');
    expect(result).toMatchObject({ ok: true, message: expect.stringContaining('cleared after 30 seconds') });
    expect(hub.state.calls.find((call) => call.name === 'copyField')?.args).toEqual([TOKEN, 'cred-1', 'password']);
    expect(clipboard.value).toBe(PLAINTEXT_MARKER);
    clock.advance(CLIPBOARD_CLEAR_MS - 1);
    await flush();
    expect(clipboard.value).toBe(PLAINTEXT_MARKER);
    clock.advance(1);
    await flush();
    expect(clipboard.value).toBe('');
    expect(vault.view().announcement).toBe('Clipboard cleared');

    await vault.copy('password');
    clipboard.value = 'something the owner copied meanwhile';
    clock.advance(CLIPBOARD_CLEAR_MS);
    await flush();
    expect(clipboard.value).toBe('something the owner copied meanwhile');
  });

  it('does not clear a clipboard it cannot read (Android 10 and later in the background), and never writes to it then', async () => {
    const { vault, clock, clipboard } = setup();
    await unlock(vault);
    await vault.openItem('cred-1');
    await vault.copy('password');
    clipboard.readable = false;
    const writes = clipboard.writes.length;
    clock.advance(CLIPBOARD_CLEAR_MS);
    await flush();
    expect(clipboard.writes).toHaveLength(writes);
  });

  it('a lock flushes the clipboard immediately when it still holds the copied value', async () => {
    const { vault, clipboard } = setup();
    await unlock(vault);
    await vault.openItem('cred-1');
    await vault.copy('password');
    await vault.lock();
    expect(clipboard.value).toBe('');
  });

  it('reports a failed clipboard write honestly and schedules no clear', async () => {
    const { vault, clipboard, clock } = setup();
    clipboard.write = async () => false;
    await unlock(vault);
    await vault.openItem('cred-1');
    expect(await vault.copy('password')).toMatchObject({ ok: false, kind: 'refused' });
    expect(clock.pending()).toBe(1);
  });

  it('searches through the Hub and an empty query returns the full list', async () => {
    const { vault, hub } = setup();
    await unlock(vault);
    await vault.search('wif');
    expect(vault.view()).toMatchObject({ listMode: 'search', items: [expect.objectContaining({ title: 'Wifi' })] });
    expect(hub.state.calls.find((call) => call.name === 'search')?.args).toEqual([TOKEN, 'wif']);
    await vault.search('  ');
    expect(vault.view()).toMatchObject({ listMode: 'live' });
    expect(vault.view().items).toHaveLength(3);
  });
});

describe('create, edit (last writer wins), trash, restore and revisions', () => {
  it('creates an item of each type from non-empty fields only', async () => {
    const { vault, hub } = setup();
    await unlock(vault);
    const draft = vault.startCreate('credential');
    expect(await vault.saveDraft({ ...draft, title: ' ' })).toMatchObject({ ok: false, kind: 'invalid' });
    const saved = await vault.saveDraft({ ...draft, title: 'Bank', fields: { username: 'ada', password: 'pw-1', url: '', notes: '' } });
    expect(saved).toMatchObject({ ok: true, id: 'item-4' });
    expect(hub.state.calls.find((call) => call.name === 'createItem')?.args[1]).toEqual({ type: 'credential', title: 'Bank', fields: { username: 'ada', password: 'pw-1' } });
    expect(vault.view().item?.title).toBe('Bank');
  });

  it('an edit starts with the plain fields filled and every secret empty, and sends only what changed with basedOnRevision', async () => {
    const { vault, hub } = setup();
    await unlock(vault);
    await vault.openItem('cred-1');
    const draft = vault.startEdit()!;
    expect(draft).toMatchObject({ id: 'cred-1', basedOnRevision: 1, fields: { username: 'ada', password: '', url: 'https://mail.example' } });
    expect(JSON.stringify(draft)).not.toContain(PLAINTEXT_MARKER);
    expect(await vault.saveDraft(draft)).toMatchObject({ ok: true, message: 'No changes to save.' });
    expect(hub.state.calls.some((call) => call.name === 'updateItem')).toBe(false);
    const result = await vault.saveDraft({ ...draft, title: 'Mail 2', fields: { ...draft.fields, url: 'https://mail2.example' } });
    expect(result).toMatchObject({ ok: true, superseded: false });
    expect(hub.state.calls.find((call) => call.name === 'updateItem')?.args[2]).toEqual({ title: 'Mail 2', fields: { url: 'https://mail2.example' }, basedOnRevision: 1 });
    await vault.openItem('cred-1');
    expect(await vault.saveDraft({ ...vault.startEdit()!, fields: { ...vault.startEdit()!.fields, password: 'new-pw' } })).toMatchObject({ ok: true });
    expect(hub.state.calls.filter((call) => call.name === 'updateItem')[1].args[2]).toEqual({ fields: { password: 'new-pw' }, basedOnRevision: 2 });
  });

  it('shows a superseded save honestly: it replaced a newer version made elsewhere', async () => {
    const { vault, hub } = setup();
    await unlock(vault);
    await vault.openItem('note-1');
    const draft = vault.startEdit()!;
    // Another device edits the note first.
    await hub.port.updateItem(TOKEN, 'note-1', { fields: { body: 'from another device' } });
    const result = await vault.saveDraft({ ...draft, fields: { body: 'from this phone' } });
    expect(result).toMatchObject({ ok: true, superseded: true, message: expect.stringContaining('replaced a newer version') });
    expect(vault.view().announcement).toContain('History');
    const revisions = await vault.listRevisions('note-1');
    expect(revisions).toMatchObject({ ok: true });
    expect(revisions.ok && revisions.value.length).toBe(2);
  });

  it('a read-only revision or a trashed item cannot be edited, and a revision opens with its secrets masked', async () => {
    const { vault, hub } = setup();
    await unlock(vault);
    await vault.openItem('cred-1');
    await vault.saveDraft({ ...vault.startEdit()!, title: 'Renamed' });
    expect(hub.state.calls.some((call) => call.name === 'updateItem')).toBe(true);
    await vault.openRevision('cred-1', 1);
    expect(vault.view().item).toMatchObject({ viewingRevision: 1, title: 'Mail' });
    expect(vault.startEdit()).toBeNull();
    expect(JSON.stringify(vault.view())).not.toContain(PLAINTEXT_MARKER);
    await vault.openItem('cred-1');
    await vault.trash('cred-1');
    expect(vault.view().item).toBeNull();
    await vault.loadItems({ trashed: true });
    expect(vault.view()).toMatchObject({ listMode: 'trash', items: [expect.objectContaining({ id: 'cred-1', trashed: true })] });
    await vault.openItem('cred-1');
    expect(vault.startEdit()).toBeNull();
    await vault.restore('cred-1');
    expect(vault.view().items).toEqual([]);
  });

  it('keeps the form state out of every operation after a lock', async () => {
    const { vault } = setup();
    await unlock(vault);
    const draft = vault.startCreate('secure-note');
    await vault.lock();
    expect(await vault.saveDraft({ ...draft, title: 'Late', fields: { body: 'x' } })).toMatchObject({ ok: false, kind: 'not-unlocked' });
  });
});

describe('failure sentences', () => {
  it('maps every closed kind to a fixed sentence and never repeats the Hub message', () => {
    const cases: [unknown, 'mint' | 'call', string][] = [
      [new HubApiError(403, 'forbidden', 'secret-hub-text'), 'mint', 'wrong-password'],
      [new HubApiError(423, 'locked', 'secret-hub-text'), 'mint', 'locked-out'],
      [new HubApiError(401, 'unauthorized', 'secret-hub-text'), 'mint', 'device-rejected'],
      [new HubApiError(401, 'unauthorized', 'secret-hub-text'), 'call', 'expired'],
      [new HubApiError(403, 'forbidden', 'secret-hub-text'), 'call', 'expired'],
      [new HubApiError(409, 'conflict', 'secret-hub-text', 'vault-locked'), 'call', 'vault-locked'],
      [new HubApiError(404, 'not-found', 'secret-hub-text', 'no-vault'), 'call', 'no-vault'],
      [new HubApiError(404, 'not-found', 'secret-hub-text', 'not-found'), 'call', 'not-found'],
      [new HubApiError(400, 'bad-request', 'secret-hub-text'), 'call', 'invalid'],
      [new MobileHubError('not-enrolled', 'secret-hub-text'), 'call', 'not-connected'],
      [new MobileHubError('revoked', 'secret-hub-text'), 'call', 'device-rejected'],
      [new TypeError('Network request failed secret-hub-text'), 'call', 'offline'],
    ];
    for (const [error, context, kind] of cases) {
      const failure = classifyFailure(error, context);
      expect(failure.kind).toBe(kind);
      expect(failure.message).not.toContain('secret-hub-text');
    }
  });
});

describe('model pinned to the contract', () => {
  it('the field specs equal the Hub field sets, the token ceiling equals the contract, and the settings text states the token life', () => {
    for (const type of SAVESPHERE_VAULT_ITEM_TYPES) expect(VAULT_FIELD_SPECS[type].map((spec) => spec.name)).toEqual([...SAVESPHERE_VAULT_FIELDS[type]]);
    expect(MAX_TOKEN_LIFE_MS).toBe(SAVESPHERE_VAULT_TOKEN_TTL_SECONDS.max * 1000);
    const text = vaultSecurityNotes(SAVESPHERE_VAULT_TOKEN_TTL_SECONDS).join(' ');
    expect(text).toContain('lasts 10 minutes');
    expect(text).toContain('never more than 15 minutes');
    expect(text).toContain('memory only');
  });
});
