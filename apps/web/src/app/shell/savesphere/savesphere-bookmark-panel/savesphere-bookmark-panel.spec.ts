import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import { bookmark, createFakeSaveSpherePort } from '../../../core/savesphere/testing/fake-savesphere-port';
import { SaveSphereBookmarkPanel } from './savesphere-bookmark-panel';

const flush = async (fixture: { detectChanges(): void; whenStable(): Promise<void> }): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    fixture.detectChanges();
  }
};

const view = (overrides: Parameters<typeof bookmark>[1] = {}, markdown: string | null = null, snapshotError: string | null = null) => ({
  bookmark: bookmark('a', overrides),
  snapshot: markdown === null ? null : { markdown, truncated: false, snapshotAt: '2026-12-08T10:00:00.000Z', title: null, byline: 'Jane Writer', siteName: null },
  snapshotError,
});

async function render(portOverrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}, editable = true) {
  TestBed.resetTestingModule();
  const port = createFakeSaveSpherePort(portOverrides);
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: SAVESPHERE, useValue: port }] });
  const fixture = TestBed.createComponent(SaveSphereBookmarkPanel);
  fixture.componentRef.setInput('itemId', 'a');
  fixture.componentRef.setInput('editable', editable);
  fixture.detectChanges();
  await flush(fixture);
  const root = fixture.nativeElement as HTMLElement;
  const q = (id: string): HTMLElement | null => root.querySelector(`[data-testid="${id}"]`);
  return { port, fixture, root, q };
}

describe('SaveSphereBookmarkPanel (Milestone 899)', () => {
  it('shows the site, an external link that cannot reach back, the description and the fetch state', async () => {
    const { q } = await render({
      getBookmark: vi.fn(async () => view({ url: 'https://www.example.com/post', finalUrl: 'https://example.com/post-final', siteName: 'Example Blog', description: 'A <b>short</b> description.' })),
    });
    const link = q('savesphere-bookmark-link') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://example.com/post-final');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.textContent).toContain('https://example.com/post-final');
    // The description is text, not markup.
    expect(q('savesphere-bookmark-description')?.textContent).toBe('A <b>short</b> description.');
    expect(q('savesphere-bookmark-description')?.querySelector('b')).toBeNull();
    expect(q('savesphere-bookmark-fetch-state')?.textContent).toContain('Fetched');
  });

  it('never links or opens a javascript: or data: address', async () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
      const { root, q } = await render({ getBookmark: vi.fn(async () => view({ url, finalUrl: null })) });
      expect(q('savesphere-bookmark-link')).toBeNull();
      expect(q('savesphere-bookmark-unsafe')?.textContent).toBe(url);
      expect(root.textContent).toContain('never opened');
      expect(root.querySelector('a[href^="javascript"], a[href^="data"]')).toBeNull();
    }
  });

  it('loads the icon and preview image from the same-origin blob route only', async () => {
    const { root } = await render({ getBookmark: vi.fn(async () => view({ iconSha256: 'a'.repeat(64), imageSha256: 'b'.repeat(64) })) });
    expect([...root.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([
      `/api/v1/savesphere/blobs/${'a'.repeat(64)}`, `/api/v1/savesphere/blobs/${'b'.repeat(64)}`,
    ]);
  });

  it('refetches on request and disables Refetch while the Hub is reading the page', async () => {
    const { port, fixture, q } = await render({ getBookmark: vi.fn(async () => view({ fetchState: 'failed', fetchError: 'timeout' })), refetchBookmark: vi.fn(async () => bookmark('a', { fetchState: 'pending' })) });
    expect(q('savesphere-bookmark-fetch')?.textContent).toContain('The site did not answer in time');
    (q('savesphere-bookmark-refetch') as HTMLButtonElement).click();
    await flush(fixture);
    expect(port.refetchBookmark).toHaveBeenCalledWith('a');
    expect((q('savesphere-bookmark-refetch') as HTMLButtonElement).disabled).toBe(true);
    expect(q('savesphere-bookmark-fetch-state')?.textContent).toContain('Fetching');
    expect(q('savesphere-bookmark-notice')?.textContent).toContain('Refetch queued');
  });

  it('draws the archive toggle for each state, with the error code as a sentence', async () => {
    const states: Array<[Parameters<typeof bookmark>[1], string, string, boolean, boolean]> = [
      [{ archiveState: 'none' }, 'Not archived', 'false', false, true],
      [{ archiveState: 'pending' }, 'Archiving', 'true', true, false],
      [{ archiveState: 'done' }, 'Archived', 'true', true, false],
      [{ archiveState: 'failed', archiveError: 'timeout' }, 'Failed', 'false', false, true],
      [{ archiveState: 'refused', archiveError: 'needs-js-runtime' }, 'Not possible', 'false', false, true],
    ];
    for (const [overrides, label, pressed, , enabled] of states) {
      const { q } = await render({ getBookmark: vi.fn(async () => view(overrides)) });
      const toggle = q('savesphere-bookmark-archive-toggle') as HTMLButtonElement;
      expect(q('savesphere-bookmark-archive-state')?.textContent, label).toContain(label);
      expect(toggle.getAttribute('aria-pressed'), label).toBe(pressed);
      expect(!toggle.disabled, label).toBe(enabled);
    }
    const { q } = await render({ getBookmark: vi.fn(async () => view({ archiveState: 'refused', archiveError: 'needs-js-runtime' })) });
    expect(q('savesphere-bookmark-archive-detail')?.textContent).toContain('JavaScript runtime');
  });

  it('asks for the original when the toggle is pressed', async () => {
    const { port, fixture, q } = await render({ archiveBookmark: vi.fn(async () => bookmark('a', { archiveState: 'refused', archiveError: 'needs-yt-dlp' })) });
    (q('savesphere-bookmark-archive-toggle') as HTMLButtonElement).click();
    await flush(fixture);
    expect(port.archiveBookmark).toHaveBeenCalledWith('a');
    expect(q('savesphere-bookmark-archive-detail')?.textContent).toContain('Needs yt-dlp');
  });

  it('is read-only for a trashed bookmark', async () => {
    const { q } = await render({}, false);
    expect((q('savesphere-bookmark-archive-toggle') as HTMLButtonElement).disabled).toBe(true);
    expect((q('savesphere-bookmark-refetch') as HTMLButtonElement).disabled).toBe(true);
  });

  describe('the saved page text', () => {
    it('renders Markdown as plain text nodes: a hostile page can add no element, link or image', async () => {
      const markdown = [
        '# A <script>alert(1)</script> title', '', 'Text with [a link](https://example.com/a) and [bad](javascript:alert(1)) and ![pixel](https://tracker.example/p.png).', '',
        '<img src=x onerror=alert(1)>', '', '- <iframe src="javascript:alert(1)"></iframe>', '- **bold**', '', '```', '<svg onload=alert(1)>', '```',
      ].join('\n');
      const { root, q } = await render({ getBookmark: vi.fn(async () => view({}, markdown)) });
      const text = q('savesphere-snapshot-text') as HTMLElement;
      expect(text.querySelector('script, img, iframe, svg, style, object, embed, form')).toBeNull();
      expect(text.textContent).toContain('<script>alert(1)</script>');
      expect(text.textContent).toContain('[image: pixel]');
      const links = [...text.querySelectorAll('a')];
      expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com/a']);
      expect(links[0]?.getAttribute('rel')).toBe('noopener noreferrer');
      expect(links[0]?.getAttribute('target')).toBe('_blank');
      expect(text.getAttribute('role')).toBe('region');
      expect(root.textContent).toContain('Jane Writer');
    });

    it('draws only the first part of a very long text until asked for the rest', async () => {
      const markdown = Array.from({ length: 1500 }, (_, i) => `Paragraph number ${i} with some words to fill the space.`).join('\n\n');
      const { fixture, q, root } = await render({ getBookmark: vi.fn(async () => view({}, markdown)) });
      const before = (q('savesphere-snapshot-text') as HTMLElement).querySelectorAll('p').length;
      expect(before).toBeLessThan(1500);
      [...root.querySelectorAll('button')].find((button) => button.textContent?.includes('Show the rest'))?.click();
      await flush(fixture);
      expect((q('savesphere-snapshot-text') as HTMLElement).querySelectorAll('p').length).toBe(1500);
      // Drawing 1,500 paragraphs in jsdom is slow on a loaded CI runner; it exceeded the 5 s default there.
    }, 30_000);

    it('says why there is no text, or that none was saved', async () => {
      expect((await render({ getBookmark: vi.fn(async () => view({}, null, 'no-article')) })).q('savesphere-snapshot-error')?.textContent).toContain('no article-like text');
      expect((await render({ getBookmark: vi.fn(async () => view({})) })).q('savesphere-snapshot-none')).not.toBeNull();
    });
  });

  it('shows one "needs the Hub" line, and calls nothing, where the host has no inbox', async () => {
    const { port, q } = await render({ capabilities: { history: false, purge: false, markReviewed: false, vault: false, inbox: false } });
    expect(q('savesphere-bookmark-needs-hub')?.textContent).toContain('need the Hub');
    expect(port.getBookmark).not.toHaveBeenCalled();
  });

  it('shows a Hub that cannot be reached as an error with Retry', async () => {
    const { root } = await render({ getBookmark: vi.fn(async () => { throw new TypeError('Failed to fetch'); }) });
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('could not be reached');
  });
});
