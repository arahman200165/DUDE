/**
 * Shared SaveSphere metadata limits (32-SS2, Milestone 864). The Hub validates with them, replicas and the web client
 * check them before queueing an operation, and the metadata merge refuses to grow past them. A metadata record stays far
 * inside `SYNC_LIMITS.maxRecordBytes` (128 KiB): the worst case is 50 tags of 64 characters plus 50 collection IDs.
 * Document ceilings (4 MiB state, 256 KiB per update) are not repeated here: they belong to `@dude-devtools/savesphere-doc` and
 * to the Device Agent's `ceilings.ts` (PD-161).
 */
export const TITLE_MAX_LENGTH = 300;
export const TAG_NAME_MAX_LENGTH = 64;
export const TAGS_PER_ITEM_MAX = 50;
export const COLLECTIONS_PER_ITEM_MAX = 50;
export const COLLECTION_NAME_MAX_LENGTH = 120;
/** Deepest notebook or collection nesting the Hub accepts (a root collection is depth 1). */
export const COLLECTION_DEPTH_MAX = 8;
export const LINK_LABEL_MAX_LENGTH = 200;
/** Typed and wikilink-derived links one item may own. */
export const LINKS_PER_ITEM_MAX = 1000;
export const SNAPSHOT_LABEL_MAX_LENGTH = 120;
/** Longest attachment file name kept (display data, the same bound as an upload's). */
export const ATTACHMENT_NAME_MAX_LENGTH = 255;
/** Attachments (live and trashed) one note may hold. A file has exactly one. There is no size cap: uploads are bounded by free disk (PD-148). */
export const ATTACHMENTS_PER_ITEM_MAX = 200;
/** Longest block ID the validators accept (`savesphere-doc` mints 15-character IDs). */
export const BLOCK_ID_MAX_LENGTH = 64;

/** The capture envelope (32-SS3, PD-184). `CAPTURE_TEXT_MAX_BYTES` is a UTF-8 byte ceiling the Hub enforces after parsing (a schema `maxLength` counts characters, which can be fewer bytes). */
export const CAPTURE_TEXT_MAX_BYTES = 256 * 1024;
export const CAPTURE_URL_MAX_LENGTH = 8192;
export const CAPTURE_REMARK_MAX_LENGTH = 4000;
/** Completed uploads one capture may carry. */
export const CAPTURE_FILES_MAX = 50;
export const CAPTURE_KEY_MIN_LENGTH = 8;
export const CAPTURE_KEY_MAX_LENGTH = 128;
export const CAPTURE_SOURCE_FIELD_MAX_LENGTH = 512;
