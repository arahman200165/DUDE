import Type, { type Static } from 'typebox';
import { SaveSphereBookmark } from './savesphere-capture.schema.js';
import { HUB_SAVESPHERE_PATH } from './savesphere-notes.schema.js';

/**
 * Bookmark link fetching (32-SS3, Milestone 896, PD-190, PD-199). Credential: the OWNER on every route (owner cookie with CSRF in the browser, owner bearer on desktop).
 *
 * - `POST /api/v1/savesphere/bookmarks/:id/refetch`     queues the link metadata job again for one bookmark (the owner's "refresh"): the fetch state goes back to `pending` and the
 *                                                         answer is the bookmark. It runs even when automatic fetching is off, because the owner asked. A trashed or unknown item is 404, an
 *                                                         item that is not a bookmark is 404 too. Audited as `savesphere.item-updated` (the item id only).
 * - `GET  /api/v1/savesphere/bookmarks/:id`            the bookmark's URL fields plus its readable-text snapshot (Milestone 899, PD-190: the derived artifact, as Markdown text with its front matter parsed
 *                                                         off; never HTML). A trashed, unknown or non-bookmark item is 404. The icon and preview image are blobs served by `GET /blobs/:sha` (the Hub serves
 *                                                         a bookmark's own `iconSha256` and `imageSha256` as raster images; nothing else that is not an attachment).
 * - `GET|PUT /api/v1/savesphere/settings/link-fetch`    the owner switch for AUTOMATIC link fetching: `metadata` false stops a new bookmark from being fetched (it is `skipped` with the
 *                                                         code `disabled`). PUT audits `savesphere.settings-changed`.
 */
export const HUB_SAVESPHERE_LINK_FETCH_SETTINGS_PATH = `${HUB_SAVESPHERE_PATH}/settings/link-fetch`;
export const saveSphereBookmarkPath = (id: string): string => `${HUB_SAVESPHERE_PATH}/bookmarks/${encodeURIComponent(id)}`;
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

const NullableText = (max: number) => Type.Union([Type.String({ maxLength: max }), Type.Null()]);

/** The readable-text snapshot of a bookmark (the derived artifact): Markdown text (at most about 2 MiB; `truncated` says the page text was cut), when it was taken and the few page facts its front matter carried. */
export const SaveSphereBookmarkSnapshot = Type.Object(
  {
    markdown: Type.String({ maxLength: 2_200_000 }),
    truncated: Type.Boolean(),
    snapshotAt: NullableText(40),
    title: NullableText(1000),
    byline: NullableText(1000),
    siteName: NullableText(1000),
  },
  { additionalProperties: false },
);
export type SaveSphereBookmarkSnapshot = Static<typeof SaveSphereBookmarkSnapshot>;

/** `snapshot` is null while there is none; `snapshotError` is the closed code of a failed attempt (`no-article`, `timeout`, ...), never a message, a URL or page text. */
export const SaveSphereBookmarkView = Type.Object(
  { bookmark: SaveSphereBookmark, snapshot: Type.Union([SaveSphereBookmarkSnapshot, Type.Null()]), snapshotError: NullableText(64) },
  { additionalProperties: false },
);
export type SaveSphereBookmarkView = Static<typeof SaveSphereBookmarkView>;
