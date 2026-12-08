import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CaptureSubmitter } from '../../../core/savesphere/savesphere-capture';
import { CAPTURE_SUBMITTER } from '../../../core/savesphere/savesphere-capture-submitter';
import { SaveSphereError } from '../../../core/savesphere/savesphere.port';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import { createFakeSaveSpherePort } from '../../../core/savesphere/testing/fake-savesphere-port';
import { POPUP_CLOSE_DELAY_MS, SaveSphereCapturePage } from './savesphere-capture-page';

const flush = async (fixture: { detectChanges(): void; whenStable(): Promise<void> }): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    fixture.detectChanges();
  }
};
const receipt = (key: string) => ({ itemId: 'item9', key, channel: 'bookmarklet' as const, outcome: 'created' as const, duplicate: false });

async function render(query: Record<string, string> = {}, submit: CaptureSubmitter['submit'] = async (draft) => receipt(draft.idempotencyKey)) {
  TestBed.resetTestingModule();
  const submitter = { submit: vi.fn(submit) };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: SAVESPHERE, useValue: createFakeSaveSpherePort() },
      { provide: CAPTURE_SUBMITTER, useValue: submitter },
      { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap(query) } } },
    ],
  });
  const fixture = TestBed.createComponent(SaveSphereCapturePage);
  fixture.detectChanges();
  await flush(fixture);
  const root = fixture.nativeElement as HTMLElement;
  const field = (id: string) => root.querySelector(`#${id}`) as HTMLInputElement | HTMLTextAreaElement;
  const submit$ = async (): Promise<void> => {
    (root.querySelector('[data-testid="savesphere-capture-submit"]') as HTMLButtonElement).click();
    await flush(fixture);
  };
  return { fixture, root, submitter, field, submit$, text: () => root.textContent?.replace(/\s+/g, ' ') ?? '' };
}

describe('SaveSphereCapturePage (Milestone 899, part B)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('fills the form from the bookmarklet query and shows the markup as text, never as HTML', async () => {
    const { root, field } = await render({ url: 'https://example.com/a', title: '<b>Bold</b> title', text: '<img src=x onerror=alert(1)>', popup: '1' });
    expect(field('savesphere-capture-link').value).toBe('https://example.com/a');
    expect(field('savesphere-capture-title-field').value).toBe('<b>Bold</b> title');
    expect(field('savesphere-capture-text').value).toBe('<img src=x onerror=alert(1)>');
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('b')).toBeNull();
  });

  it('leaves out an address that is not a web link and says so without showing it', async () => {
    const { field, text } = await render({ url: 'javascript:alert(1)', title: 'x' });
    expect(field('savesphere-capture-link').value).toBe('');
    expect(text()).toContain('was not a web link');
    expect(text()).not.toContain('javascript:alert');
  });

  it('is compact in a popup and full otherwise', async () => {
    const popup = await render({ popup: '1' });
    expect(popup.root.querySelector('section')?.getAttribute('data-popup')).toBe('true');
    expect(popup.root.querySelector('[data-testid="savesphere-bookmarklet-panel"]')).toBeNull();
    const full = await render({});
    expect(full.root.querySelector('section')?.getAttribute('data-popup')).toBe('false');
    expect(full.root.querySelector('[data-testid="savesphere-bookmarklet-panel"]')).not.toBeNull();
  });

  it('saves on the bookmarklet channel and shows saved to Hub with the Saved to inbox link', async () => {
    const { submitter, submit$, root, text } = await render({ url: 'https://example.com/a', title: 'T', text: 'sel', popup: '1' });
    await submit$();
    expect(submitter.submit).toHaveBeenCalledTimes(1);
    expect(submitter.submit.mock.calls[0]![0]).toMatchObject({ channel: 'bookmarklet', url: 'https://example.com/a', title: 'T', text: 'sel' });
    expect(root.querySelector('[data-testid="savesphere-capture-receipt-state"]')?.textContent).toBe('saved to Hub');
    expect(text()).toContain('Saved to inbox.');
    expect(root.querySelector('[data-testid="savesphere-capture-inbox-link"]')?.getAttribute('href')).toBe('/savesphere/inbox');
  });

  it('closes a popup after a success, and only then, and never closes the full page', async () => {
    // Only the popup's own close timer is intercepted; everything else keeps the real clock.
    const closers: (() => void)[] = [];
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === POPUP_CLOSE_DELAY_MS) {
        closers.push(fn);
        return 0;
      }
      return real(fn, ms);
    }) as unknown as typeof setTimeout);
    const close = vi.spyOn(window, 'close').mockImplementation(() => undefined);

    const popup = await render({ popup: '1', text: 'x' });
    await popup.submit$();
    expect(closers).toHaveLength(1);
    expect(close).not.toHaveBeenCalled();
    closers[0]!();
    expect(close).toHaveBeenCalledTimes(1);

    closers.length = 0;
    const failing = await render({ popup: '1', text: 'x' }, async () => { throw new SaveSphereError('unreachable', 'down'); });
    await failing.submit$();
    expect(closers).toHaveLength(0);

    const full = await render({ text: 'x' });
    await full.submit$();
    expect(closers).toHaveLength(0);
  });

  it('shows a failure (offline included) with the failed label and keeps the form for Retry with the same key', async () => {
    let fail = true;
    const { submitter, submit$, text, field } = await render({ text: 'keep' }, async (draft) => {
      if (fail) throw new SaveSphereError('unreachable', 'You are offline, so nothing was saved.');
      return receipt(draft.idempotencyKey);
    });
    await submit$();
    expect(text()).toContain('failed');
    expect(text()).toContain('You are offline');
    expect(field('savesphere-capture-text').value).toBe('keep');
    fail = false;
    await submit$();
    expect(submitter.submit.mock.calls[0]![0].idempotencyKey).toBe(submitter.submit.mock.calls[1]![0].idempotencyKey);
    expect(text()).toContain('Saved to inbox.');
  });

  it('refuses a link field that is not a web address, without a request', async () => {
    const { submitter, submit$, field, fixture, text } = await render({ text: 'x' });
    const link = field('savesphere-capture-link');
    link.value = 'javascript:alert(1)';
    link.dispatchEvent(new Event('input'));
    await flush(fixture);
    await submit$();
    expect(submitter.submit).not.toHaveBeenCalled();
    expect(text()).toContain('must be a web address');
  });

  it('has labels on every field and a polite status region', async () => {
    const { root } = await render({});
    for (const id of ['savesphere-capture-link', 'savesphere-capture-title-field', 'savesphere-capture-text', 'savesphere-capture-remark']) {
      expect(root.querySelector(`label[for="${id}"]`)).not.toBeNull();
    }
    expect(root.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();
  });

  describe('the share target (Milestone 900)', () => {
    it('shows the receipt of a share the Hub worker kept, as locally saved, with nothing from the sender', async () => {
      const { root, text, submitter } = await render({ shared: '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11' });
      expect(root.querySelector('[data-testid="savesphere-capture-receipt-state"]')?.textContent).toBe('locally saved');
      expect(text()).toContain('Your share is saved on this device');
      expect(root.querySelector('a[href*="/savesphere/"]:not([href$="/inbox"])')).toBeNull();
      expect(submitter.submit).not.toHaveBeenCalled();
    });

    it('ignores a shared key that is not a key', async () => {
      const { root } = await render({ shared: '<img src=x onerror=alert(1)>' });
      expect(root.querySelector('[data-testid="savesphere-capture-receipt"]')).toBeNull();
      expect(root.querySelector('img')).toBeNull();
    });

    it('says why a share could not be kept in a fixed sentence and shows the form', async () => {
      const { root, text } = await render({ 'share-error': 'too-large' });
      expect(root.querySelector('[data-testid="savesphere-capture-share-error"]')?.getAttribute('role')).toBe('alert');
      expect(text()).toContain('too large to keep in this browser');
      expect(root.querySelector('#savesphere-capture-text')).not.toBeNull();
      const hostile = await render({ 'share-error': '<b>x</b>' });
      expect(hostile.text()).toContain('could not be saved. Nothing was saved');
      expect(hostile.root.querySelector('b')).toBeNull();
    });

    it('shows a capture that the queue only saved locally as locally saved, without a link to an item', async () => {
      const { root, field, submit$ } = await render({}, async (draft) => ({ queued: true, key: draft.idempotencyKey, state: 'locally-saved' }));
      field('savesphere-capture-text').value = 'a note';
      field('savesphere-capture-text').dispatchEvent(new Event('input'));
      await submit$();
      expect(root.querySelector('[data-testid="savesphere-capture-receipt-state"]')?.textContent).toBe('locally saved');
      expect(root.textContent).toContain('Saved on this device');
      expect(root.textContent).not.toContain('Open the item');
    });
  });
});
