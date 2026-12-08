import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it } from 'vitest';
import { PANEL_DEFINITIONS } from '../../../core/registry/panel-definitions';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import { createFakeSaveSpherePort, inboxEntry, item } from '../../../core/savesphere/testing/fake-savesphere-port';
import { SaveSphereCapturePanel, SaveSphereInboxPanel } from './savesphere-home-panels';

const flush = async (fixture: { detectChanges(): void; whenStable(): Promise<void> }): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    fixture.detectChanges();
  }
};

function setup(overrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}) {
  TestBed.resetTestingModule();
  const port = createFakeSaveSpherePort(overrides);
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: SAVESPHERE, useValue: port }] });
  return port;
}

describe('SaveSphere capture Home panels (Milestone 899, part B)', () => {
  it('are contributed through their own panel manifests, shown only where the inbox exists', () => {
    for (const id of ['savesphere-capture', 'savesphere-inbox']) {
      const panel = PANEL_DEFINITIONS.find((candidate) => candidate.id === id);
      expect(panel, id).toBeDefined();
      expect(panel?.deferUntilVisible).toBe(true);
      expect(panel?.dataDependencies).toContain('savesphere');
      expect(panel?.defaultPlacement).toBeUndefined();
      setup();
      expect(TestBed.runInInjectionContext(() => panel!.showWhen!())).toBe(true);
      setup({ capabilities: { history: false, purge: false, markReviewed: false, vault: false, inbox: false } });
      expect(TestBed.runInInjectionContext(() => panel!.showWhen!())).toBe(false);
      setup({ available: false });
      expect(TestBed.runInInjectionContext(() => panel!.showWhen!())).toBe(false);
    }
  });

  it('Quick capture hosts the capture box', async () => {
    setup();
    const fixture = TestBed.createComponent(SaveSphereCapturePanel);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-capture-box textarea')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Quick capture');
  });

  it('Inbox shows the count and the latest items as links', async () => {
    setup({
      inboxCount: async () => ({ total: 3, needsReview: 0, duplicates: 0, snoozed: 0, nextWakeAt: null }),
      inboxList: async () => ({ entries: [inboxEntry(item('a', { title: 'First capture' })), inboxEntry(item('b', { title: 'Second' }))], nextCursor: null }),
    });
    const fixture = TestBed.createComponent(SaveSphereInboxPanel);
    fixture.detectChanges();
    await flush(fixture);
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('[data-testid="savesphere-inbox-panel-count"]')?.textContent).toContain('3 items in the inbox');
    const links = [...root.querySelectorAll<HTMLAnchorElement>('ul a')];
    expect(links.map((a) => [a.textContent?.trim(), a.getAttribute('href')])).toEqual([['First capture', '/savesphere/a'], ['Second', '/savesphere/b']]);
    expect(root.querySelector('a[href="/savesphere/inbox"]')).not.toBeNull();
  });

  it('Inbox says it is empty, and shows an error with Retry', async () => {
    setup();
    const empty = TestBed.createComponent(SaveSphereInboxPanel);
    empty.detectChanges();
    await flush(empty);
    expect(empty.nativeElement.textContent).toContain('Your inbox is empty');
    setup({ inboxCount: async () => { throw new Error('down'); } });
    const failed = TestBed.createComponent(SaveSphereInboxPanel);
    failed.detectChanges();
    await flush(failed);
    expect(failed.nativeElement.textContent).toContain('Retry');
  });
});
