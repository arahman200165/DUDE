import Type, { type Static } from 'typebox';
import { SAVESPHERE_ID_PATTERN } from './savesphere-notes.schema.js';
import { SAVESPHERE_DOC_KINDS, SaveSphereDocId } from './savesphere-doc.schema.js';

/**
 * A note's body over HTTP (32-SS2, Milestone 867, PD-158, PD-161): the snapshot a replica rebases onto, the batch push and the numbered pull. The live editor
 * uses the socket (`savesphere-doc.schema.ts`); these routes serve any client that has no socket and the replicas' native code.
 *
 * Credential: OWNER only here (cookie plus CSRF, or owner bearer); the device-credential variants of the push and pull used by the Device Agent and Android are
 * added with the replica routes of Milestone 876. A body is bytes, never JSON: updates travel as base64 (standard alphabet, padded). The Hub numbers every
 * accepted update per document (`seq`), so a replica needs no state vector: it keeps `seq`, pulls `afterSeq`, and rebases onto `GET .../doc` when it falls behind.
 *
 * - `GET  /api/v1/savesphere/items/:id/doc`                   the merged state (`Y.encodeStateAsUpdate`, at most 4 MiB) and the number it covers.
 * - `POST /api/v1/savesphere/items/:id/doc/updates`           push a batch (at most 512 KiB decoded, each update at most 256 KiB); all or none.
 * - `GET  /api/v1/savesphere/items/:id/doc/updates?afterSeq`  pull numbered updates after a number, a page at a time.
 *
 * Document kinds (32-SS4, Milestone 967, PD-218): all three routes, here and on the replica surface, take an optional `docId` QUERY parameter (a `doc_id`). Without it the route is the item's
 * `note-body` (these item-keyed forms are the stable aliases); with it the route addresses that document of the item (its `canvas`, or one `pdf-annotations` layer), checked against the item
 * (a `doc_id` that is not the item's answers 404). `GET .../doc` answers `docId` and `kind`. The sync limits apply to each document on its own.
 *
 * Refusals: 413 with reason `update-too-large` (one update over 256 KiB), `batch-too-large` (a batch over 512 KiB) or `doc-too-large` (the merged document would pass
 * 4 MiB); 400 `invalid-update` (bytes Yjs cannot decode, or invalid base64); 404 for an unknown item; 409 `unsupported-type` for a file (no body). Nothing is stored when
 * one is answered. A writer MAY ship its own passages and links with an update; the Hub validates the field's shape and drops it, and recomputes both from its merged
 * state (the trust rule of the materializer).
 */
export const savesphereItemDocPath = (id: string): string => `/api/v1/savesphere/items/${encodeURIComponent(id)}/doc`;
export const savesphereItemDocUpdatesPath = (id: string): string => `${savesphereItemDocPath(id)}/updates`;

/** The PD-158 and PD-161 ceilings, mirrored from `@dude-devtools/savesphere-doc` and the Hub store (contracts cannot depend on Yjs). */
export const SAVESPHERE_DOC_BATCH_CEILING_BYTES = 512 * 1024;
export const SAVESPHERE_DOC_UPDATE_CEILING_BYTES = 256 * 1024;
export const SAVESPHERE_DOC_STATE_CEILING_BYTES = 4 * 1024 * 1024;
/** Base64 characters of a batch at its ceiling; the schema allows up to this so an oversized update reaches the Hub's typed 413 instead of a generic 400. */
export const SAVESPHERE_DOC_BATCH_BASE64_MAX = Math.ceil(SAVESPHERE_DOC_BATCH_CEILING_BYTES / 3) * 4;
/** The most updates one push may carry. */
export const SAVESPHERE_DOC_BATCH_MAX_UPDATES = 128;
/** The route's request body limit: a full batch as base64 plus the writer's (ignored) derived data and the JSON around it. */
export const SAVESPHERE_DOC_PUSH_BODY_LIMIT = 2 * 1024 * 1024;

const Id = Type.String({ pattern: SAVESPHERE_ID_PATTERN });
const Instant = Type.String({ minLength: 1, maxLength: 40 });
const Base64 = Type.String({ pattern: '^[A-Za-z0-9+/]*={0,2}$', maxLength: SAVESPHERE_DOC_BATCH_BASE64_MAX });

/** The optional `docId` query of the three document routes (PD-218); absent means the item's note body. */
export const SaveSphereDocAddressQuery = Type.Object({ docId: Type.Optional(SaveSphereDocId) }, { additionalProperties: false });
export type SaveSphereDocAddressQuery = Static<typeof SaveSphereDocAddressQuery>;

export const SaveSphereDocStateResponse = Type.Object({
  itemId: Id,
  /** The document: `note-body:<itemId>` unless `docId` was asked for. Always sent by a 32-SS4 Hub; absent from an older one (then it is the note body). */
  docId: Type.Optional(SaveSphereDocId),
  kind: Type.Optional(Type.Unsafe<(typeof SAVESPHERE_DOC_KINDS)[number]>({ type: 'string', enum: [...SAVESPHERE_DOC_KINDS] })),
  /** `Y.encodeStateAsUpdate` of the merged document, base64. */
  state: Type.String({ pattern: '^[A-Za-z0-9+/]*={0,2}$' }),
  /** The newest update number the state covers. */
  seq: Type.Integer({ minimum: 0 }),
  /** Decoded size of `state`. */
  bytes: Type.Integer({ minimum: 0 }),
});
export type SaveSphereDocStateResponse = Static<typeof SaveSphereDocStateResponse>;

export const SaveSphereDocUpdateInput = Type.Object(
  {
    /** One Yjs update, base64, at most 256 KiB decoded. */
    update: Base64,
    /** The writer's own derived data: shape-checked and dropped (the Hub derives both itself). */
    passages: Type.Optional(Type.Array(Type.Unknown(), { maxItems: 10_000 })),
    links: Type.Optional(Type.Array(Type.Unknown(), { maxItems: 10_000 })),
  },
  { additionalProperties: false },
);
export type SaveSphereDocUpdateInput = Static<typeof SaveSphereDocUpdateInput>;

export const SaveSphereDocPushRequest = Type.Object(
  { updates: Type.Array(SaveSphereDocUpdateInput, { minItems: 1, maxItems: SAVESPHERE_DOC_BATCH_MAX_UPDATES }) },
  { additionalProperties: false },
);
export type SaveSphereDocPushRequest = Static<typeof SaveSphereDocPushRequest>;

export const SaveSphereDocPushResponse = Type.Object({
  /** One result per pushed update, in order: the number it was given, or `duplicate` when it changed nothing (a replay; it consumed no number). */
  results: Type.Array(Type.Object({ seq: Type.Integer({ minimum: 0 }), duplicate: Type.Boolean() })),
  /** The newest update number of the document after the push. */
  lastSeq: Type.Integer({ minimum: 0 }),
});
export type SaveSphereDocPushResponse = Static<typeof SaveSphereDocPushResponse>;

export const SAVESPHERE_DOC_UPDATE_ORIGINS = ['client', 'hub-repair', 'restore'] as const;

export const SaveSphereDocPulledUpdate = Type.Object({
  seq: Type.Integer({ minimum: 1 }),
  /** Base64. */
  update: Type.String({ pattern: '^[A-Za-z0-9+/]*={0,2}$' }),
  origin: Type.Unsafe<(typeof SAVESPHERE_DOC_UPDATE_ORIGINS)[number]>({ type: 'string', enum: [...SAVESPHERE_DOC_UPDATE_ORIGINS] }),
  deviceId: Type.Union([Type.String(), Type.Null()]),
  at: Instant,
});
export type SaveSphereDocPulledUpdate = Static<typeof SaveSphereDocPulledUpdate>;

export const SaveSphereDocPullQuery = Type.Object(
  { docId: Type.Optional(SaveSphereDocId), afterSeq: Type.Optional(Type.String({ pattern: '^(0|[1-9][0-9]{0,15})$' })), limit: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,3}$' })) },
  { additionalProperties: false },
);

export const SaveSphereDocPullResponse = Type.Object({
  updates: Type.Array(SaveSphereDocPulledUpdate),
  /** The newest update number of the document (not of the page). */
  lastSeq: Type.Integer({ minimum: 0 }),
  hasMore: Type.Boolean(),
});
export type SaveSphereDocPullResponse = Static<typeof SaveSphereDocPullResponse>;
