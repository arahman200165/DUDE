import Type, { type Static } from 'typebox';
import { SaveSphereBookmark } from './savesphere-capture.schema.js';
import { HUB_SAVESPHERE_PATH } from './savesphere-notes.schema.js';

/**
 * Bookmark link fetching (32-SS3, Milestone 896, PD-190, PD-199). Credential: the OWNER on every route (owner cookie with CSRF in the browser, owner bearer on desktop).
 *
 * - `POST /api/v1/savesphere/bookmarks/:id/refetch`     queues the link metadata job again for one bookmark (the owner's "refresh"): the fetch state goes back to `pending` and the
 *                                                         answer is the bookmark. It runs even when automatic fetching is off, because the owner asked. A trashed or unknown item is 404, an
 *                                                         item that is not a bookmark is 404 too. Audited as `savesphere.item-updated` (the item id only).
 * - `GET|PUT /api/v1/savesphere/settings/link-fetch`    the owner switch for AUTOMATIC link fetching: `metadata` false stops a new bookmark from being fetched (it is `skipped` with the
 *                                                         code `disabled`). PUT audits `savesphere.settings-changed`.
 */
export const HUB_SAVESPHERE_LINK_FETCH_SETTINGS_PATH = `${HUB_SAVESPHERE_PATH}/settings/link-fetch`;
export const saveSphereBookmarkRefetchPath = (id: string): string => `${HUB_SAVESPHERE_PATH}/bookmarks/${encodeURIComponent(id)}/refetch`;
/** The key of the link-fetch setting in the `settings` table (migration 0011). */
export const SAVESPHERE_LINK_FETCH_KEY = 'capture.link-fetch';

export const SaveSphereLinkFetchSettings = Type.Object(
  {
    /** Whether a new bookmark's page metadata, icon and preview image are fetched automatically. Default true. */
    metadata: Type.Boolean(),
    updatedAt: Type.Union([Type.String({ minLength: 1, maxLength: 40 }), Type.Null()]),
  },
  { additionalProperties: false },
);
export type SaveSphereLinkFetchSettings = Static<typeof SaveSphereLinkFetchSettings>;

export const SaveSphereLinkFetchSettingsRequest = Type.Object({ metadata: Type.Boolean() }, { additionalProperties: false });
export type SaveSphereLinkFetchSettingsRequest = Static<typeof SaveSphereLinkFetchSettingsRequest>;

export const SaveSphereBookmarkRefetchResponse = SaveSphereBookmark;
export type SaveSphereBookmarkRefetchResponse = Static<typeof SaveSphereBookmarkRefetchResponse>;
