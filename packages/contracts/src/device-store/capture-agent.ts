/**
 * The desktop capture queue as the Device Agent serves it to desktop main (32-SS3, Milestone 901, PD-184, PD-188). A capture (typed text, a pasted link, an owner remark and any
 * dropped or picked files) is acknowledged from a durable local queue before any network call, then the Agent uploads the staged files with the device credential and posts
 * the envelope with ONE idempotency key kept across retries. The renderer never supplies a path of its own: a path reaches `capture.submit` only from the preload's
 * `webUtils.getPathForFile` on a real dropped `File`, or from a native file dialog in main, and the Agent copies each file into its private staging folder before it acknowledges.
 *
 * ONE table, `CAPTURE_METHODS`, names every method, its IPC channel (`dude:savesphere:capture:*`, the main window's bridge), its argument arity and its strict parser. Desktop main
 * parses with it before the Agent is called and the Agent parses again before it acts. Nothing here ever carries a credential, and no method can name a vault item: a capture
 * is an inbox item (the vault is never an automatic destination, PD-184).
 */

export const CAPTURE_DRAFT_CHANNELS = ['quick', 'drop'] as const;
export type CaptureDraftChannel = (typeof CAPTURE_DRAFT_CHANNELS)[number];

export const CAPTURE_DRAFT_FILES_MAX = 20;
export const CAPTURE_DRAFT_TEXT_MAX_CHARS = 256 * 1024;
export const CAPTURE_DRAFT_URL_MAX = 8192;
export const CAPTURE_DRAFT_REMARK_MAX = 4000;
export const CAPTURE_DRAFT_TITLE_MAX = 300;
export const CAPTURE_PATH_MAX = 4096;
export const CAPTURE_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
/** The characters of the text a queue entry shows (a preview, never the whole capture). */
export const CAPTURE_PREVIEW_CHARS = 160;

/** What the owner typed or dropped. `paths` are absolute local paths of regular files; a folder, a missing file or an unreadable one refuses the whole submit. */
export interface CaptureDraftParams {
  channel: CaptureDraftChannel;
  title?: string;
  text?: string;
  url?: string;
  remark?: string;
  paths?: string[];
}

/**
 * Why the queue is not draining right now (a sentence for the owner: `captureBlockMessage`). None of these loses anything: the capture stays on this device and goes up when the
 * reason clears.
 * - `not-enrolled`: this device has no Hub (standalone, or never paired);
 * - `category-off`: the `savesphere` sync category is off on this device (or the Hub says so);
 * - `paused`: sync is paused on this device;
 * - `offline`: the Hub is not reachable;
 * - `device-refused`: the Hub refuses this device's credential (revoked or rejected);
 * - `hub-unavailable`: the Hub is reachable but not trustworthy or not compatible right now (authority changed, untrusted certificate, an old Hub).
 */
export const CAPTURE_BLOCK_REASONS = ['not-enrolled', 'category-off', 'paused', 'offline', 'device-refused', 'hub-unavailable'] as const;
export type CaptureBlockReason = (typeof CAPTURE_BLOCK_REASONS)[number];

export const CAPTURE_BLOCK_MESSAGES: Readonly<Record<CaptureBlockReason, string>> = {
  'not-enrolled': 'This device is not connected to a Hub. Captures are kept here until it is.',
  'category-off': 'SaveSphere sync is off on this device. Captures are kept here; turn it on in Settings to send them.',
  paused: 'Sync is paused on this device. Captures are kept here until it resumes.',
  offline: 'The Hub is not reachable. Captures are kept here and upload when it is back.',
  'device-refused': 'The Hub is not accepting this device. Captures are kept here; reconnect the device to send them.',
  'hub-unavailable': 'The Hub cannot take captures right now. They are kept here and upload when it can.',
};
export const captureBlockMessage = (reason: CaptureBlockReason): string => CAPTURE_BLOCK_MESSAGES[reason];

/** The save states a queue entry can be in (PD-164; the same vocabulary as `SaveState` in `@dude-devtools/savesphere`). */
export type CaptureQueueState = 'locally-saved' | 'pending-upload' | 'saved-to-hub' | 'failed';
const QUEUE_STATES: readonly CaptureQueueState[] = ['locally-saved', 'pending-upload', 'saved-to-hub', 'failed'];

export interface CaptureStatus {
  /** Why nothing is moving, or null when the queue is free to drain. */
  blockedBy: CaptureBlockReason | null;
  message: string | null;
  /** Row counts only, never content. */
  counts: { locallySaved: number; pendingUpload: number; savedToHub: number; failed: number };
  /** ISO time of the next scheduled retry, or null. */
  nextAttemptAt: string | null;
  /** True while a drain run is in flight. */
  draining: boolean;
}

export interface CaptureSubmitResult {
  key: string;
  state: 'locally-saved';
  /** How long the local acknowledgement took (staging included), in milliseconds. */
  ackMs: number;
  fileCount: number;
  blockedBy: CaptureBlockReason | null;
  message: string | null;
}

/** One entry of the window's "Waiting to upload" list. Local content: the text is a short preview, never the whole capture, and no staged path is ever returned. */
export interface CaptureQueueEntry {
  key: string;
  channel: string;
  state: CaptureQueueState;
  attempts: number;
  nextAttemptAt: string | null;
  /** A closed code (`refused`, `too-large`, `gave-up`, `staged-file-missing`, ...) while the capture is failing or failed. */
  errorCode: string | null;
  itemId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  title: string | null;
  textPreview: string | null;
  url: string | null;
  hasRemark: boolean;
  files: Array<{ name: string; size: number; mime: string; state: 'staged' | 'uploading' | 'uploaded' | 'failed' }>;
}

type None = Record<string, never>;

export interface CaptureAgentMethodMap {
  /** Stages every file, writes the queue row and answers at once (`locally saved`); the upload happens afterwards. Refused with a closed code (`empty`, `too-large`, `file-unreadable`, `queue-full`). */
  'capture.submit': { params: CaptureDraftParams; result: CaptureSubmitResult };
  /** Newest first. Default states: everything not yet saved to the Hub. */
  'capture.list': { params: { states?: CaptureQueueState[]; limit?: number }; result: CaptureQueueEntry[] };
  /** The owner's Retry on a failed capture: back to pending upload, due now. */
  'capture.retry': { params: { key: string }; result: { retried: boolean } };
  /** Deletes the capture and its staged files from this device. Needs `confirmed: true` (the window shows the two-step first); anything else is refused `confirmation-required`. */
  'capture.discard': { params: { key: string; confirmed: boolean }; result: { discarded: boolean } };
  'capture.status': { params: None; result: CaptureStatus };
}
export type CaptureAgentMethod = keyof CaptureAgentMethodMap;

/** Pushed to every desktop connection when the queue's counts, blocked reason or schedule changed. Counts only: the renderer refetches `capture.list` for what it shows. */
export interface AgentCaptureChangedEvent { type: 'event'; event: 'capture.changed'; status: CaptureStatus }

// ---- Strict parsers --------------------------------------------------------------------------------------------------------------------------

export type CaptureParsed<P> = { readonly ok: true; readonly params: P } | { readonly ok: false; readonly message: string };
export type CaptureParser<P> = (value: unknown) => CaptureParsed<P>;

const bad = (message: string): { ok: false; message: string } => ({ ok: false, message });
const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
function closed(v: unknown, allowed: readonly string[]): Record<string, unknown> | null {
  if (!isPlain(v)) return null;
  for (const key of Object.keys(v)) if (!allowed.includes(key)) return null;
  return v;
}
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;

/**
 * An absolute local path a capture may read: a drive path (`C:\x`, `C:/x`), a UNC share (`\\server\share\x`) or a POSIX absolute path. Device namespaces (`\\?\`, `\\.\`), NUL, `..`
 * segments, relative paths and anything over 4096 characters are refused. Shape only: whether it is a regular file is the Agent's check, made when it stages the copy.
 */
export function isCaptureSourcePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 3 || value.length > CAPTURE_PATH_MAX || value.includes('\0')) return false;
  if (value.startsWith('\\\\?\\') || value.startsWith('\\\\.\\') || value.startsWith('//?/') || value.startsWith('//./')) return false;
  const absolute = /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/?.][^\\/]*\\[^\\/]+/.test(value) || value.startsWith('/');
  if (!absolute) return false;
  return !value.split(/[\\/]/).includes('..');
}

/** An http(s) link (what a bookmark can be); other schemes and credentials in the address are refused here, the Hub decides the rest. */
export function isCaptureUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > CAPTURE_DRAFT_URL_MAX) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
  } catch { return false; }
}

const parseDraft: CaptureParser<CaptureDraftParams> = (v) => {
  const o = closed(v, ['channel', 'title', 'text', 'url', 'remark', 'paths']);
  if (o === null) return bad('Expected { channel, title?, text?, url?, remark?, paths? }.');
  if (o['channel'] !== 'quick' && o['channel'] !== 'drop') return bad('channel must be "quick" or "drop".');
  const params: CaptureDraftParams = { channel: o['channel'] };
  if (o['title'] !== undefined) {
    if (typeof o['title'] !== 'string' || o['title'].length > CAPTURE_DRAFT_TITLE_MAX) return bad('title is too long.');
    params.title = o['title'];
  }
  if (o['text'] !== undefined) {
    if (typeof o['text'] !== 'string' || o['text'].length > CAPTURE_DRAFT_TEXT_MAX_CHARS) return bad('text must be at most 256 KiB.');
    params.text = o['text'];
  }
  if (o['url'] !== undefined) {
    if (!isCaptureUrl(o['url'])) return bad('url must be an http or https address of at most 8192 characters.');
    params.url = o['url'];
  }
  if (o['remark'] !== undefined) {
    if (typeof o['remark'] !== 'string' || o['remark'].length > CAPTURE_DRAFT_REMARK_MAX) return bad('remark is too long.');
    params.remark = o['remark'];
  }
  if (o['paths'] !== undefined) {
    const paths = o['paths'];
    if (!Array.isArray(paths) || paths.length > CAPTURE_DRAFT_FILES_MAX || !paths.every(isCaptureSourcePath)) return bad('paths must be at most 20 absolute local file paths.');
    if (new Set(paths).size !== paths.length) return bad('paths must not repeat.');
    params.paths = [...paths];
  }
  return { ok: true, params };
};

const keyOnly: CaptureParser<{ key: string }> = (v) => {
  const o = closed(v, ['key']);
  return o !== null && typeof o['key'] === 'string' && CAPTURE_KEY_RE.test(o['key']) ? { ok: true, params: { key: o['key'] } } : bad('Expected { key }.');
};

interface MethodDefinition<M extends CaptureAgentMethod> {
  readonly channel: string;
  /** Exact number of arguments the renderer passes: 0, or 1 (one plain object). */
  readonly arity: 0 | 1;
  readonly parse: CaptureParser<CaptureAgentMethodMap[M]['params']>;
}

export const CAPTURE_METHODS = {
  'capture.submit': { channel: 'dude:savesphere:capture:submit', arity: 1, parse: parseDraft },
  'capture.list': {
    channel: 'dude:savesphere:capture:list', arity: 1,
    parse: (v) => {
      const o = closed(v, ['states', 'limit']);
      if (o === null) return bad('Expected { states?, limit? }.');
      const params: { states?: CaptureQueueState[]; limit?: number } = {};
      if (o['states'] !== undefined) {
        const states = o['states'];
        if (!Array.isArray(states) || states.length > 4 || !states.every((s): s is CaptureQueueState => typeof s === 'string' && (QUEUE_STATES as readonly string[]).includes(s))) return bad('states must name save states.');
        params.states = [...new Set(states)];
      }
      if (o['limit'] !== undefined) {
        if (!isInt(o['limit'], 1, 500)) return bad('limit must be from 1 to 500.');
        params.limit = o['limit'];
      }
      return { ok: true, params };
    },
  },
  'capture.retry': { channel: 'dude:savesphere:capture:retry', arity: 1, parse: keyOnly },
  'capture.discard': {
    channel: 'dude:savesphere:capture:discard', arity: 1,
    parse: (v) => {
      const o = closed(v, ['key', 'confirmed']);
      if (o === null || typeof o['key'] !== 'string' || !CAPTURE_KEY_RE.test(o['key']) || typeof o['confirmed'] !== 'boolean') return bad('Expected { key, confirmed }.');
      return { ok: true, params: { key: o['key'], confirmed: o['confirmed'] } };
    },
  },
  'capture.status': { channel: 'dude:savesphere:capture:status', arity: 0, parse: (v) => (closed(v, []) === null ? bad('Takes no parameters.') : { ok: true, params: {} }) },
} as const satisfies { readonly [M in CaptureAgentMethod]: MethodDefinition<M> };

export const CAPTURE_AGENT_METHODS = Object.keys(CAPTURE_METHODS) as CaptureAgentMethod[];
export const CAPTURE_CHANGED_CHANNEL = 'dude:savesphere:capture:changed';

export function isCaptureAgentMethod(value: unknown): value is CaptureAgentMethod {
  return typeof value === 'string' && (CAPTURE_AGENT_METHODS as readonly string[]).includes(value);
}

/** Shape check for a pushed `capture.changed` frame (the status is plain data: a reason, counts, a time). */
export function parseCaptureChangedEvent(frame: Record<string, unknown>): AgentCaptureChangedEvent | null {
  const status = frame['status'];
  if (!isPlain(status)) return null;
  const { blockedBy, message, counts, nextAttemptAt, draining } = status;
  if (blockedBy !== null && !(typeof blockedBy === 'string' && (CAPTURE_BLOCK_REASONS as readonly string[]).includes(blockedBy))) return null;
  if (message !== null && (typeof message !== 'string' || message.length > 300)) return null;
  if (nextAttemptAt !== null && (typeof nextAttemptAt !== 'string' || nextAttemptAt.length > 40)) return null;
  if (typeof draining !== 'boolean' || !isPlain(counts)) return null;
  for (const key of ['locallySaved', 'pendingUpload', 'savedToHub', 'failed']) if (!isInt(counts[key], 0, 1_000_000)) return null;
  return {
    type: 'event', event: 'capture.changed',
    status: {
      blockedBy: blockedBy as CaptureBlockReason | null, message, nextAttemptAt, draining,
      counts: { locallySaved: counts['locallySaved'] as number, pendingUpload: counts['pendingUpload'] as number, savedToHub: counts['savedToHub'] as number, failed: counts['failed'] as number },
    },
  };
}
