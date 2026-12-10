import { describe, expect, it } from 'vitest';
import { SAVESPHERE_ARCHIVE_ERROR_CODES } from '@dude-devtools/contracts/hub';
import {
  bookmarkHost, bookmarkImageHref, bookmarkLink, canRequestArchive, describeArchive, describeFetch, describeSnapshotError, isBookmarkBusy, safeExternalUrl,
} from './savesphere-bookmark';
import { bookmark } from './testing/fake-savesphere-port';

describe('safeExternalUrl', () => {
  it('links only http and https, never script, data or file URLs', () => {
    expect(safeExternalUrl('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c');
    expect(safeExternalUrl('http://example.com')).toBe('http://example.com/');
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd', 'vbscript:x', 'blob:https://x/1', 'ftp://x/y', '//example.com', 'example.com', '', 'https://user:pw@example.com/']) {
      expect(safeExternalUrl(bad), bad).toBeNull();
    }
    expect(safeExternalUrl(null)).toBeNull();
    expect(safeExternalUrl(`https://example.com/${'a'.repeat(9000)}`)).toBeNull();
  });

  it('prefers the page the bookmark ended at and falls back to the captured address', () => {
    expect(bookmarkLink({ url: 'https://a.example/x', finalUrl: 'https://b.example/y' })).toBe('https://b.example/y');
    expect(bookmarkLink({ url: 'https://a.example/x', finalUrl: 'javascript:alert(1)' })).toBe('https://a.example/x');
    expect(bookmarkLink({ url: 'javascript:alert(1)', finalUrl: null })).toBeNull();
    expect(bookmarkHost({ url: 'https://www.a.example/x', finalUrl: null })).toBe('a.example');
  });
});

describe('the state words', () => {
  it('words every fetch state, with a fixed sentence for a closed code and never the code itself', () => {
    expect(describeFetch(bookmark('a', { fetchState: 'pending' }))).toMatchObject({ label: 'Fetching', tone: 'neutral' });
    expect(describeFetch(bookmark('a', { fetchState: 'done' }))).toMatchObject({ label: 'Fetched', tone: 'ok' });
    expect(describeFetch(bookmark('a', { fetchState: 'blocked', fetchError: 'address' }))).toMatchObject({ label: 'Blocked', tone: 'warn' });
    expect(describeFetch(bookmark('a', { fetchState: 'failed', fetchError: 'timeout' })).detail).toBe('The site did not answer in time. Refetch tries again.');
    expect(describeFetch(bookmark('a', { fetchState: 'skipped', fetchError: 'disabled' })).detail).toContain('switched off');
    expect(describeFetch(bookmark('a', { fetchState: 'failed', fetchError: '<img src=x onerror=alert(1)>' })).detail).toBe('The fetch did not finish. Refetch tries again.');
  });

  it('words every archive state and has a sentence for every error code the Hub can record', () => {
    expect(describeArchive(bookmark('a')).label).toBe('Not archived');
    expect(describeArchive(bookmark('a', { archiveState: 'pending' })).label).toBe('Archiving');
    expect(describeArchive(bookmark('a', { archiveState: 'done' })).label).toBe('Archived');
    for (const code of SAVESPHERE_ARCHIVE_ERROR_CODES) {
      const state = ['disabled', 'needs-yt-dlp', 'needs-js-runtime', 'host-not-allowed', 'address'].includes(code) ? 'refused' : 'failed';
      const text = describeArchive(bookmark('a', { archiveState: state, archiveError: code }));
      expect(text.detail, code).not.toMatch(/did not finish|could not run the archive|archive failed\.$/);
    }
    expect(describeArchive(bookmark('a', { archiveState: 'refused', archiveError: 'needs-yt-dlp' })).detail).toContain('Needs yt-dlp');
    expect(describeArchive(bookmark('a', { archiveState: 'refused', archiveError: 'needs-js-runtime' })).detail).toContain('JavaScript runtime');
    expect(describeArchive(bookmark('a', { archiveState: 'refused', archiveError: 'needs-sign-in' })).detail).toContain('without signing in');
  });

  it('lets the owner ask again only when nothing is running or saved', () => {
    expect(canRequestArchive({ archiveState: 'none' })).toBe(true);
    expect(canRequestArchive({ archiveState: 'failed' })).toBe(true);
    expect(canRequestArchive({ archiveState: 'refused' })).toBe(true);
    expect(canRequestArchive({ archiveState: 'pending' })).toBe(false);
    expect(canRequestArchive({ archiveState: 'done' })).toBe(false);
    expect(isBookmarkBusy({ fetchState: 'pending', archiveState: 'none' })).toBe(true);
    expect(isBookmarkBusy({ fetchState: 'done', archiveState: 'pending' })).toBe(true);
    expect(isBookmarkBusy({ fetchState: 'failed', archiveState: 'done' })).toBe(false);
  });

  it('turns a valid hash into the same-origin blob URL and a bad one into nothing', () => {
    expect(bookmarkImageHref('a'.repeat(64))).toBe(`/api/v1/savesphere/blobs/${'a'.repeat(64)}`);
    expect(bookmarkImageHref('nope')).toBeNull();
    expect(bookmarkImageHref(null)).toBeNull();
  });

  it('words a snapshot error and a missing one', () => {
    expect(describeSnapshotError(null)).toBeNull();
    expect(describeSnapshotError('no-article')).toContain('no article-like text');
    expect(describeSnapshotError('whatever')).toBe('The page text could not be saved.');
  });
});
