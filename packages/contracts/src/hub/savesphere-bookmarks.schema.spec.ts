import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { HUB_AUDIT_EVENTS } from './audit.js';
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
      fetchState: 'pending', fetchError: null, fetchedAt: null, archiveState: 'none',
    };
    expect(Value.Check(SaveSphereBookmarkRefetchResponse, bookmark)).toBe(true);
    expect(Value.Check(SaveSphereBookmarkRefetchResponse, { ...bookmark, fetchState: 'later' })).toBe(false);
  });

  it('declares the fetch-blocked audit event', () => {
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.fetch-blocked');
  });
});
