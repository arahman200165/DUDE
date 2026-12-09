import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { IMAP_REMOVE_CONSEQUENCE_CLASS, MAIL_CONNECTION_REMOVE_ACTION } from '../../../../core/savesphere/savesphere-mail-connections';
import { settle } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereImapPanel } from './savesphere-imap-panel';
import { byId, provideImapAdmin } from './savesphere-imap.spec-helper';

/**
 * Destructive-Action Contract for removing an IMAP mailbox connection (32-SS3, Milestone 909; PD-192; class `secret-management`: the Hub deletes the stored app password and writes nothing to the mailbox).
 * Step one, "Remove...", only shows a preview; step two, "Remove connection" inside that preview, is the one gesture that calls the Hub (which also asks for the password). Rendering, opening the preview,
 * keeping the connection, other actions and a second click never remove.
 */
describe('IMAP connection removal boundary', () => {
  async function setup() {
    TestBed.resetTestingModule();
    localStorage.clear();
    const admin = provideImapAdmin();
    const fixture = TestBed.createComponent(SaveSphereImapPanel);
    await settle(fixture);
    return { fixture, el: fixture.nativeElement as HTMLElement, admin };
  }
  const click = async (fixture: { whenStable(): Promise<unknown>; detectChanges(): void }, el: HTMLElement, test: string): Promise<void> => {
    (byId(el, test) as HTMLButtonElement).click();
    await settle(fixture);
  };

  it('declares its action and consequence classes', () => {
    expect(MAIL_CONNECTION_REMOVE_ACTION).toBe('savesphere.mail-connection-remove');
    expect([...IMAP_REMOVE_CONSEQUENCE_CLASS]).toEqual(['secret-management']);
  });

  it('rendering never removes', async () => {
    const { admin, el } = await setup();
    expect(admin.removeImapConnection).not.toHaveBeenCalled();
    expect(byId(el, 'imap-remove-preview')).toBeNull();
  });

  it('Remove... only previews what will happen and sends nothing', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'imap-remove');
    expect(admin.removeImapConnection).not.toHaveBeenCalled();
    expect(byId(el, 'imap-remove-preview')?.textContent).toContain('Nothing has been changed yet');
  });

  it('Keep it discards the preview without removing', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'imap-remove');
    await click(fixture, el, 'imap-remove-cancel');
    expect(admin.removeImapConnection).not.toHaveBeenCalled();
    expect(byId(el, 'imap-remove-preview')).toBeNull();
  });

  it('other actions do not remove', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'imap-toggle');
    await click(fixture, el, 'imap-poll');
    await click(fixture, el, 'imap-change-folder');
    expect(admin.removeImapConnection).not.toHaveBeenCalled();
  });

  it('only the confirm button in the preview removes, once, and the preview closes', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'imap-remove');
    const apply = byId(el, 'imap-remove-apply') as HTMLButtonElement;
    apply.click();
    apply.click();
    await settle(fixture);
    expect(admin.removeImapConnection).toHaveBeenCalledTimes(1);
    expect(admin.removeImapConnection).toHaveBeenCalledWith('im1');
    expect(byId(el, 'imap-remove-preview')).toBeNull();
  });
});
