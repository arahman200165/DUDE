import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { MAIL_CONNECTION_REMOVE_ACTION, MAIL_CONNECTION_REMOVE_CONSEQUENCE_CLASS } from '../../../../core/savesphere/savesphere-mail-connections';
import { settle } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereGmailPanel } from './savesphere-gmail-panel';
import { SaveSphereMicrosoftPanel } from './savesphere-microsoft-panel';
import { byId, provideConnectionsAdmin } from './savesphere-mail-connections.spec-helper';

/**
 * Destructive-Action Contract for removing a mailbox connection (32-SS3, Milestone 908 part B; PD-192; classes `remote-write` and `secret-management`: the Hub deletes the stored refresh token and,
 * for Gmail, asks Google to revoke it). Step one, "Remove...", only shows a preview; step two, "Remove connection" inside that preview, is the one gesture that calls the Hub (which also asks for the
 * password). Rendering, opening the preview, keeping the connection, other actions and a second click never remove.
 */
describe.each([
  { name: 'Gmail', component: SaveSphereGmailPanel, prefix: 'gmail', remove: 'removeMailConnection', id: 'gm1' },
  { name: 'Microsoft', component: SaveSphereMicrosoftPanel, prefix: 'microsoft', remove: 'removeGraphConnection', id: 'ms1' },
] as const)('$name connection removal boundary', ({ component, prefix, remove, id }) => {
  async function setup() {
    TestBed.resetTestingModule();
    localStorage.clear();
    const admin = provideConnectionsAdmin();
    const fixture = TestBed.createComponent(component as Type<unknown>);
    await settle(fixture);
    return { fixture, el: fixture.nativeElement as HTMLElement, admin };
  }
  const click = async (fixture: { whenStable(): Promise<unknown>; detectChanges(): void }, el: HTMLElement, test: string): Promise<void> => {
    (byId(el, test) as HTMLButtonElement).click();
    await settle(fixture);
  };

  it('declares its action and consequence classes', () => {
    expect(MAIL_CONNECTION_REMOVE_ACTION).toBe('savesphere.mail-connection-remove');
    expect([...MAIL_CONNECTION_REMOVE_CONSEQUENCE_CLASS]).toEqual(['remote-write', 'secret-management']);
  });

  it('rendering never removes', async () => {
    const { admin, el } = await setup();
    expect(admin[remove]).not.toHaveBeenCalled();
    expect(byId(el, `${prefix}-remove-preview`)).toBeNull();
  });

  it('Remove... only previews what will happen and sends nothing', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, `${prefix}-remove`);
    expect(admin[remove]).not.toHaveBeenCalled();
    expect(byId(el, `${prefix}-remove-preview`)?.textContent).toContain('Nothing has been changed yet');
  });

  it('Keep it discards the preview without removing', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, `${prefix}-remove`);
    await click(fixture, el, `${prefix}-remove-cancel`);
    expect(admin[remove]).not.toHaveBeenCalled();
    expect(byId(el, `${prefix}-remove-preview`)).toBeNull();
  });

  it('other actions do not remove', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, `${prefix}-toggle`);
    await click(fixture, el, `${prefix}-poll`);
    expect(admin[remove]).not.toHaveBeenCalled();
  });

  it('only the confirm button in the preview removes, once, and the preview closes', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, `${prefix}-remove`);
    const apply = byId(el, `${prefix}-remove-apply`) as HTMLButtonElement;
    apply.click();
    apply.click();
    await settle(fixture);
    expect(admin[remove]).toHaveBeenCalledTimes(1);
    expect(admin[remove]).toHaveBeenCalledWith(id);
    expect(byId(el, `${prefix}-remove-preview`)).toBeNull();
  });
});
