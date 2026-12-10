import Type, { type Static } from 'typebox';

/**
 * The SaveSphere document socket (32-SS2, Milestone 866, PD-158, PD-161, PD-176). A WebSocket for the Yjs clients of a rich note (the web
 * and the Electron editor): JSON control frames (text) travel next to binary frames laid out as the collaboration socket's
 * `[channel][kind: 0 sync][y-protocols payload]` (the codec lives in `@dude-devtools/collab-doc`; contracts cannot depend on it). Credential: an owner
 * cookie or owner bearer session, checked before the upgrade (a device token is refused: devices sync documents over the HTTP log of
 * Milestone 867); anything else is a plain 401 and never becomes a socket. Hello and close codes are those of the realtime socket
 * (`REALTIME_CLOSE_CODES`).
 *
 * Catch-up is state-vector based and only here (PD-158): after `opened` the Hub sends sync step 1 with its state vector, answers a client
 * step 1 with the missing diff as step 2, and applies a client step 2 or update. Every applied client update is answered with an `ack`
 * carrying the Hub's per-document sequence number (the editor's "saved to Hub" state, PD-164); every other socket of the same item receives
 * the update as a sync update frame. An update over the PD-161 ceilings is answered with a `doc-error` and the channel stays open.
 */
export const HUB_SAVESPHERE_DOC_PATH = '/api/v1/savesphere/doc';

/** A binary frame larger than this closes the connection with the protocol-error code (a frame within it that breaks a ceiling is a typed `doc-error`). */
export const SAVESPHERE_DOC_MAX_FRAME_BYTES = 512 * 1024;
/** Largest JSON control frame. */
export const SAVESPHERE_DOC_MAX_CONTROL_BYTES = 1024;
/** Items one connection can have open; channels are numbered 1 to this value. */
export const SAVESPHERE_DOC_MAX_CHANNELS = 8;
/** At most this many frames (control and binary) per connection per window, or the connection is closed with the rate-limited code. */
export const SAVESPHERE_DOC_RATE_LIMIT_FRAMES = 600;
export const SAVESPHERE_DOC_RATE_LIMIT_WINDOW_MS = 10_000;
/** At most this many inbound bytes per connection per window (the same close code). */
export const SAVESPHERE_DOC_RATE_LIMIT_BYTES = 8 * 1024 * 1024;

const Channel = Type.Integer({ minimum: 1, maximum: SAVESPHERE_DOC_MAX_CHANNELS });
const ItemId = Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' });

export const SAVESPHERE_DOC_ERROR_CODES = ['not-found', 'unsupported-type', 'update-too-large', 'doc-too-large', 'invalid-update', 'limit', 'unavailable'] as const;
export type SaveSphereDocErrorCode = (typeof SAVESPHERE_DOC_ERROR_CODES)[number];

export const SaveSphereDocClientControl = Type.Union([
  Type.Object({ type: Type.Literal('hello'), protocolVersion: Type.Integer({ minimum: 1 }), minHubProtocol: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('open'), channel: Channel, item: ItemId }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('close'), channel: Channel }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('heartbeat') }, { additionalProperties: false }),
]);
export type SaveSphereDocClientControl = Static<typeof SaveSphereDocClientControl>;

export const SaveSphereDocServerControl = Type.Union([
  Type.Object({
    type: Type.Literal('welcome'),
    protocolVersion: Type.Integer({ minimum: 1 }),
    sessionKind: Type.Union([Type.Literal('owner-cookie'), Type.Literal('owner-bearer')]),
    heartbeatIntervalMs: Type.Integer({ minimum: 1 }),
  }, { additionalProperties: false }),
  /** `seq` is the newest update number of the document when it was opened. */
  Type.Object({ type: Type.Literal('opened'), channel: Channel, item: ItemId, seq: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  /** The Hub applied (or recognized as already applied, `duplicate`) the client's update and numbered it `seq`. */
  Type.Object({ type: Type.Literal('ack'), channel: Channel, seq: Type.Integer({ minimum: 0 }), duplicate: Type.Boolean() }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('doc-error'),
    channel: Channel,
    code: Type.Unsafe<SaveSphereDocErrorCode>({ type: 'string', enum: [...SAVESPHERE_DOC_ERROR_CODES] }),
    message: Type.Optional(Type.String({ maxLength: 200 })),
  }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('error'), code: Type.String({ maxLength: 64 }) }, { additionalProperties: false }),
]);
export type SaveSphereDocServerControl = Static<typeof SaveSphereDocServerControl>;
