import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { HUB_AUDIT_EVENTS } from './audit.js';
import {
  HUB_SAVESPHERE_ARCHIVE_SETTINGS_PATH, SAVESPHERE_ARCHIVE_ERROR_CODES, SAVESPHERE_ARCHIVE_KEY, SAVESPHERE_ARCHIVE_MAX_BYTES_DEFAULT, SAVESPHERE_ARCHIVE_MAX_BYTES_MAX, SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_DEFAULT,
  SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MIN, SaveSphereArchiveSettings, SaveSphereArchiveSettingsRequest, SaveSphereBookmarkArchiveResponse, saveSphereBookmarkArchivePath,
} from './savesphere-archive.schema.js';
import {
  HUB_SAVESPHERE_LINK_FETCH_SETTINGS_PATH, SAVESPHERE_LINK_FETCH_KEY, SaveSphereBookmarkRefetchResponse, SaveSphereLinkFetchSettings, SaveSphereLinkFetchSettingsRequest, saveSphereBookmarkRefetchPath,
} from './savesphere-bookmarks.schema.js';

describe('SaveSphere bookmark link-fetch contract (Milestone 896)', () => {
  it('builds the paths and the settings key', () => {
    expect(saveSphereBookmarkRefetchPath('a b')).toBe('/api/v1/savesphere/bookmarks/a%20b/refetch');
    expect(HUB_SAVESPHERE_LINK_FETCH_SETTINGS_PATH).toBe('/api/v1/savesphere/settings/link-fetch');
    expect(SAVESPHERE_LINK_FETCH_KEY).toBe('capture.link-fetch');
  });

  it('validates the settings, the request and the refetch answer, and refuses extra fields', () => {
    expect(Value.Check(SaveSphereLinkFetchSettings, { metadata: true, updatedAt: null })).toBe(true);
    expect(Value.Check(SaveSphereLinkFetchSettings, { metadata: 'yes', updatedAt: null })).toBe(false);
    expect(Value.Check(SaveSphereLinkFetchSettingsRequest, { metadata: false })).toBe(true);
    expect(Value.Check(SaveSphereLinkFetchSettingsRequest, { metadata: false, extra: 1 })).toBe(false);
    expect(Value.Check(SaveSphereLinkFetchSettingsRequest, {})).toBe(false);
    const bookmark = {
      itemId: 'i1', url: 'https://example.com', normalizedUrl: 'https://example.com/', finalUrl: null, siteName: null, description: null, iconSha256: null, imageSha256: null,
      fetchState: 'pending', fetchError: null, fetchedAt: null, archiveState: 'none', archiveError: null,
    };
    expect(Value.Check(SaveSphereBookmarkRefetchResponse, bookmark)).toBe(true);
    expect(Value.Check(SaveSphereBookmarkRefetchResponse, { ...bookmark, fetchState: 'later' })).toBe(false);
  });

  it('declares the fetch-blocked audit event', () => {
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.fetch-blocked');
  });
});

describe('SaveSphere archive original contract (Milestone 897)', () => {
  const settings = { enabled: false, ytDlpPath: null, ytDlpVersion: null, jsRuntimePath: null, ffmpegPath: null, maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_DEFAULT, timeoutSeconds: SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_DEFAULT, updatedAt: null };
  const { ytDlpVersion: _v, updatedAt: _u, ...request } = settings;

  it('builds the paths and the settings key, and declares the audit events', () => {
    expect(saveSphereBookmarkArchivePath('a b')).toBe('/api/v1/savesphere/bookmarks/a%20b/archive');
    expect(HUB_SAVESPHERE_ARCHIVE_SETTINGS_PATH).toBe('/api/v1/savesphere/settings/archive');
    expect(SAVESPHERE_ARCHIVE_KEY).toBe('capture.archive');
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.archive-completed');
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.archive-refused');
  });

  it('keeps the plan\'s defaults: 2 GiB and 30 minutes', () => {
    expect(SAVESPHERE_ARCHIVE_MAX_BYTES_DEFAULT).toBe(2 * 1024 ** 3);
    expect(SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_DEFAULT).toBe(1800);
    expect(SAVESPHERE_ARCHIVE_ERROR_CODES).toEqual(expect.arrayContaining(['needs-yt-dlp', 'needs-js-runtime', 'needs-sign-in', 'timeout', 'too-large']));
  });

  it('validates the settings and the request, bounds the numbers and refuses extra fields', () => {
    expect(Value.Check(SaveSphereArchiveSettings, settings)).toBe(true);
    expect(Value.Check(SaveSphereArchiveSettings, { ...settings, ytDlpPath: '/opt/yt-dlp', ytDlpVersion: '2026.12.06' })).toBe(true);
    expect(Value.Check(SaveSphereArchiveSettings, { ...settings, maxBytes: 1 })).toBe(false);
    expect(Value.Check(SaveSphereArchiveSettingsRequest, request)).toBe(true);
    expect(Value.Check(SaveSphereArchiveSettingsRequest, { ...request, extra: 1 })).toBe(false);
    expect(Value.Check(SaveSphereArchiveSettingsRequest, { ...request, enabled: 'yes' })).toBe(false);
    expect(Value.Check(SaveSphereArchiveSettingsRequest, { ...request, ytDlpPath: '' })).toBe(false);
    expect(Value.Check(SaveSphereArchiveSettingsRequest, { ...request, timeoutSeconds: 5 })).toBe(false);
    expect(Value.Check(SaveSphereArchiveSettingsRequest, { ...request, maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_MAX + 1 })).toBe(false);
    expect(Value.Check(SaveSphereArchiveSettingsRequest, { ...request, timeoutSeconds: SAVESPHERE_ARCHIVE_TIMEOUT_SECONDS_MIN })).toBe(true);
  });

  it('answers the request with the bookmark, which now carries the closed archive error', () => {
    const bookmark = {
      itemId: 'i1', url: 'https://vimeo.com/1', normalizedUrl: 'https://vimeo.com/1', finalUrl: null, siteName: null, description: null, iconSha256: null, imageSha256: null,
      fetchState: 'done', fetchError: null, fetchedAt: null, archiveState: 'refused', archiveError: 'needs-yt-dlp',
    };
    expect(Value.Check(SaveSphereBookmarkArchiveResponse, bookmark)).toBe(true);
    expect(Value.Check(SaveSphereBookmarkArchiveResponse, { ...bookmark, archiveError: undefined })).toBe(false);
    expect(Value.Check(SaveSphereBookmarkArchiveResponse, { ...bookmark, archiveState: 'queued' })).toBe(false);
  });
});
