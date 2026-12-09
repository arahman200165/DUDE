import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { IMAP_REFUSAL_WORDS } from '../../../../core/savesphere/savesphere-mail-connections';
import { imapConnection } from '../../../../core/savesphere/savesphere-mail-connections.spec-helper';
import { settle } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereImapPanel } from './savesphere-imap-panel';
import { IMAP_PASSWORD, allById, byId, imapList, provideImapAdmin, setInput } from './savesphere-imap.spec-helper';

async function setup(extra: Record<string, unknown> = {}) {
  localStorage.clear();
  TestBed.resetTestingModule();
  const admin = provideImapAdmin(extra);
  const fixture = TestBed.createComponent(SaveSphereImapPanel);
  const el = fixture.nativeElement as HTMLElement;
  await settle(fixture);
  return { fixture, el, admin };
}
type Fx = { whenStable(): Promise<unknown>; detectChanges(): void };
const click = async (fixture: Fx, el: HTMLElement, id: string): Promise<void> => {
  (byId(el, id) as HTMLButtonElement).click();
  await settle(fixture);
};
async function fill(fixture: Fx, el: HTMLElement, over: Record<string, string> = {}): Promise<void> {
  const values: Record<string, string> = { 'imap-host': 'imap.example.test', 'imap-username': 'owner@example.test', 'imap-password': IMAP_PASSWORD, ...over };
  for (const [id, value] of Object.entries(values)) setInput(el, id, value);
  await settle(fixture);
}
const submit = async (fixture: Fx, el: HTMLElement): Promise<void> => {
  (byId(el, 'imap-link-form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
  await settle(fixture);
};

describe('IMAP panel', () => {
  it('renders nothing where the port has no IMAP methods', async () => {
    localStorage.clear();
    TestBed.resetTestingModule();
    const admin = provideImapAdmin();
    delete (admin as Partial<typeof admin>).listImapConnections;
    const fixture = TestBed.createComponent(SaveSphereImapPanel);
    await settle(fixture);
    expect(byId(fixture.nativeElement, 'imap')).toBeNull();
  });

  it('lists a connection with the masked account, server, folder and state as words, and says it only reads', async () => {
    const { el } = await setup();
    const row = byId(el, 'imap-row') as HTMLElement;
    expect(byId(row, 'imap-account')?.textContent).toBe('o***@example.test');
    expect(byId(row, 'imap-server')?.textContent).toBe('imap.example.test:993, TLS');
    expect(byId(row, 'imap-folder')?.textContent).toContain('Folder: Inbox');
    expect(byId(row, 'connection-state')?.textContent).toContain('Working');
    expect(el.textContent).toContain('never marks a message read');
    expect(byId(el, 'imap-limits')?.textContent).toContain('Up to 5 mailboxes');
    expect(byId(el, 'imap-self-signed-note')).toBeNull();
  });

  it('shows an empty state, a fixed sentence for a closed error and a self-signed warning', async () => {
    const empty = await setup({ listImapConnections: vi.fn(async () => imapList({ connections: [] })) });
    expect(byId(empty.el, 'imap-empty')).not.toBeNull();
    const failing = await setup({ listImapConnections: vi.fn(async () => imapList({ connections: [imapConnection({ state: 'error', lastError: 'tls-failed', allowSelfSigned: true })] })) });
    expect(byId(failing.el, 'imap-row-error')?.textContent).toContain('could not be trusted');
    expect(byId(failing.el, 'imap-self-signed-note')?.textContent).toContain('not verified');
    expect(byId(failing.el, 'connection-state')?.textContent).toContain('Needs attention');
  });

  it('keeps Link disabled until the form and the password are valid, and follows the security to its usual port', async () => {
    const { fixture, el } = await setup();
    const link = byId(el, 'imap-link') as HTMLButtonElement;
    expect(link.disabled).toBe(true);
    await fill(fixture, el, { 'imap-host': 'bad host/x' });
    expect(link.disabled).toBe(true);
    expect(byId(el, 'imap-host-problem')).not.toBeNull();
    await fill(fixture, el);
    expect(link.disabled).toBe(false);
    await fill(fixture, el, { 'imap-port': '70000' });
    expect(link.disabled).toBe(true);
    expect(byId(el, 'imap-port-problem')).not.toBeNull();
    await fill(fixture, el, { 'imap-port': '993' });
    const select = byId(el, 'imap-security') as HTMLSelectElement;
    select.value = 'starttls';
    select.dispatchEvent(new Event('change'));
    await settle(fixture);
    expect((byId(el, 'imap-port') as HTMLInputElement).value).toBe('143');
  });

  it('links: sends the validated request with the password once, clears the field, refreshes and says so', async () => {
    const { fixture, el, admin } = await setup();
    await fill(fixture, el, { 'imap-link-folder': ' Receipts ' });
    const existing = byId(el, 'imap-link-existing') as HTMLInputElement;
    existing.checked = true;
    existing.dispatchEvent(new Event('change'));
    await submit(fixture, el);
    expect(admin.createImapConnection).toHaveBeenCalledExactlyOnceWith({
      host: 'imap.example.test', port: 993, security: 'tls', username: 'owner@example.test', folder: 'Receipts', includeExisting: true, password: IMAP_PASSWORD,
    });
    expect((byId(el, 'imap-password') as HTMLInputElement).value).toBe('');
    expect(byId(el, 'imap-notice')?.textContent).toContain('Mailbox linked');
    expect(admin.listImapConnections).toHaveBeenCalledTimes(2);
    expect((byId(el, 'imap-host') as HTMLInputElement).value).toBe('');
  });

  it('sends the self-signed choice only when ticked, and no folder means the Inbox', async () => {
    const { fixture, el, admin } = await setup();
    await fill(fixture, el);
    const box = byId(el, 'imap-link-self-signed') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await submit(fixture, el);
    const sent = admin.createImapConnection.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(sent).toMatchObject({ allowSelfSigned: true, includeExisting: false });
    expect('folder' in sent).toBe(false);
  });

  it.each(Object.keys(IMAP_REFUSAL_WORDS))('words the Hub refusal %s and keeps what was typed except the password', async (code) => {
    const { fixture, el } = await setup({ createImapConnection: vi.fn(async () => { throw new HubAdminError(code, 'The Hub said: SERVER-TEXT'); }) });
    await fill(fixture, el);
    await submit(fixture, el);
    expect(byId(el, 'imap-error')?.textContent).toBe(IMAP_REFUSAL_WORDS[code]);
    expect(el.textContent).not.toContain('SERVER-TEXT');
    expect((byId(el, 'imap-host') as HTMLInputElement).value).toBe('imap.example.test');
    expect((byId(el, 'imap-password') as HTMLInputElement).value).toBe('');
    expect((byId(el, 'imap-link') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a cancelled password confirmation changes nothing and asks again', async () => {
    const { fixture, el } = await setup({ createImapConnection: vi.fn(async () => { throw new HubAdminError('step-up-required', 'cancelled'); }) });
    await fill(fixture, el);
    await submit(fixture, el);
    expect(byId(el, 'imap-error')?.textContent).toContain('nothing was changed');
  });

  it('will not link when the Hub is full', async () => {
    const full = Array.from({ length: 5 }, (_, i) => imapConnection({ id: `im${i}` }));
    const { fixture, el, admin } = await setup({ listImapConnections: vi.fn(async () => imapList({ connections: full })) });
    await fill(fixture, el);
    expect((byId(el, 'imap-link') as HTMLButtonElement).disabled).toBe(true);
    expect(byId(el, 'imap-full')).not.toBeNull();
    await submit(fixture, el);
    expect(admin.createImapConnection).not.toHaveBeenCalled();
  });

  it('pauses and resumes, and polls now with the counts in words', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'imap-toggle');
    expect(admin.setImapEnabled).toHaveBeenCalledWith('im1', false);
    await click(fixture, el, 'imap-poll');
    expect(admin.pollImapConnection).toHaveBeenCalledWith('im1');
    expect(byId(el, 'imap-notice')?.textContent).toContain('2 saved, 0 already saved');
  });

  it('changes the folder from the list, with the existing-mail choice, and refreshes', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'imap-change-folder');
    expect(admin.listImapFolders).toHaveBeenCalledWith('im1');
    const select = byId(el, 'imap-folder-select') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.textContent?.trim())).toEqual(['INBOX', 'Receipts', 'Archive (archive)']);
    select.value = 'Receipts';
    select.dispatchEvent(new Event('change'));
    const existing = byId(el, 'imap-folder-existing') as HTMLInputElement;
    existing.checked = true;
    existing.dispatchEvent(new Event('change'));
    await click(fixture, el, 'imap-folder-save');
    expect(admin.setImapFolder).toHaveBeenCalledExactlyOnceWith('im1', { folder: 'Receipts', includeExisting: true });
    expect(byId(el, 'imap-folder-form')).toBeNull();
    expect(byId(el, 'imap-notice')?.textContent).toContain('Folder changed');
  });

  it('falls back to a text field when the folders cannot be listed, and shows the Hub refusal for a missing folder', async () => {
    const { fixture, el } = await setup({
      listImapFolders: vi.fn(async () => { throw new HubAdminError('network', 'x'); }),
      setImapFolder: vi.fn(async () => { throw new HubAdminError('imap-folder-not-found', 'x'); }),
    });
    await click(fixture, el, 'imap-change-folder');
    expect(byId(el, 'imap-folders-error')).not.toBeNull();
    setInput(el, 'imap-folder-text', 'Nope');
    await click(fixture, el, 'imap-folder-save');
    expect(byId(el, 'imap-error')?.textContent).toBe(IMAP_REFUSAL_WORDS['imap-folder-not-found']);
    await click(fixture, el, 'imap-folder-cancel');
    expect(byId(el, 'imap-folder-form')).toBeNull();
  });

  it('removes through the preview and says the password was deleted', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'imap-remove');
    expect(allById(el, 'imap-remove-line').length).toBe(3);
    await click(fixture, el, 'imap-remove-apply');
    expect(admin.removeImapConnection).toHaveBeenCalledWith('im1');
    expect(byId(el, 'imap-notice')?.textContent).toContain('stored app password is deleted');
  });
});

/**
 * The app password is write-only (like the Cloudflare token of Milestone 907 part B): it lives only in the one password input until the click, is cleared in the same tick, and is in no signal, text, storage,
 * address, console line or other port call.
 */
describe('IMAP panel: the app password is never retained', () => {
  const scan = (haystack: string, label: string): void => { expect(haystack, label).not.toContain(IMAP_PASSWORD); };

  async function run(outcome: 'ok' | 'rejected' | 'network') {
    const extra: Record<string, unknown> = {};
    if (outcome === 'rejected') extra['createImapConnection'] = vi.fn(async () => { throw new HubAdminError('imap-auth-failed', 'x'); });
    if (outcome === 'network') extra['createImapConnection'] = vi.fn(async () => { throw new HubAdminError('network', 'x'); });
    const { fixture, el, admin } = await setup(extra);
    await fill(fixture, el);
    const input = byId(el, 'imap-password') as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.autocomplete).toBe('off');
    scan(el.textContent ?? '', 'form text before the click');
    await submit(fixture, el);
    return { fixture, el, admin };
  }

  it.each(['ok', 'rejected', 'network'] as const)('clears the field and holds it in no signal, text, storage or address after %s', async (outcome) => {
    const { fixture, el, admin } = await run(outcome);
    expect((byId(el, 'imap-password') as HTMLInputElement).value).toBe('');
    scan(el.innerHTML, 'rendered html');
    scan(el.textContent ?? '', 'rendered text');
    const instance = fixture.componentInstance as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(instance)) {
      const shown = typeof value === 'function' && 'set' in value ? JSON.stringify((value as unknown as () => unknown)()) : JSON.stringify(value) ?? '';
      scan(shown ?? '', `property ${key}`);
    }
    for (const store of [localStorage, sessionStorage]) scan(JSON.stringify({ ...store }), 'web storage');
    scan(globalThis.location.href, 'address');
    expect(admin.createImapConnection).toHaveBeenCalledTimes(1);
    expect(admin.createImapConnection.mock.calls[0]?.[0]).toMatchObject({ password: IMAP_PASSWORD });
    for (const name of ['listImapConnections', 'listImapFolders', 'setImapEnabled', 'pollImapConnection', 'removeImapConnection'] as const) scan(JSON.stringify(admin[name].mock.calls), `port call ${name}`);
  });

  it('does not log the password', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    await run('rejected');
    for (const spy of spies) { scan(JSON.stringify(spy.mock.calls), 'console'); spy.mockRestore(); }
  });
});
