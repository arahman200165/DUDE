import { BRIDGE_IMAGE_MAX_BYTES, BRIDGE_IMAGE_TYPES, bytesOf, type BridgeImageError, type ToEditorMessage, type ToNativeMessage } from './bridge.js';
import { sniffImageHeader, validateImageFile } from './image-file.js';

/**
 * How the Android WebView gets the bytes of an `image` node (Milestone 972, PD-223): the page keeps `connect-src 'none'`, so it asks native over the bridge (`image-request`) and builds a
 * `blob:` URL from the frames that answer (`image-data`, in chunks) or gives up on an `image-error`. One request per SHA-256 (the URL is kept for every node that shows the same picture),
 * at most two in flight, a time limit on each, and only the raster types: whatever arrives is re-typed from its own header and held to the PD-236 limits again, so the page never trusts the
 * type native claims. Every URL is revoked when the loader is reset (a note was closed or another one opened) or destroyed.
 */
export type ImageRequestMessage = Extract<ToNativeMessage, { type: 'image-request' }>;
export type ImageReply = Extract<ToEditorMessage, { type: 'image-data' | 'image-error' }>;

export class ImageLoadError extends Error {
  constructor(readonly reason: BridgeImageError | 'timeout' | 'invalid' | 'closed', message: string) {
    super(message);
    this.name = 'ImageLoadError';
  }
}

export interface ImageLoaderOptions {
  /** Deliver one `image-request` to native. */
  readonly request: (message: ImageRequestMessage) => void;
  /** At most this many requests wait for native at once. Default 2. */
  readonly maxConcurrent?: number;
  /** How long one request may wait for its last frame. Default 120 s (an image that is not on the phone is downloaded first). */
  readonly timeoutMs?: number;
  /** Waits before asking again after a `not-cached` or `not-attached` answer (the attachment may still be arriving by sync); once the list is used up the image shows its placeholder. Default 3 s, 10 s, 30 s. */
  readonly retryDelaysMs?: readonly number[];
  readonly createObjectURL?: (blob: Blob) => string;
  readonly revokeObjectURL?: (url: string) => void;
  /** Timer seam for specs. */
  readonly timers?: { set(callback: () => void, ms: number): unknown; clear(handle: unknown): void };
}

export interface ImageLoader {
  /** The `blob:` URL of the attachment with this SHA-256 (one request per hash). Rejects with an `ImageLoadError`. */
  resolve(sha256: string): Promise<string>;
  /** Feed one `image-data` or `image-error` frame from native. Anything that answers no request this loader made is ignored. */
  receive(message: ImageReply): void;
  /** Forget everything (revokes the URLs, rejects what waits): the note was closed or another opened. The loader stays usable. */
  reset(): void;
  /** `reset`, for good. */
  destroy(): void;
}

const SHA256 = /^[0-9a-f]{64}$/;

interface Entry {
  readonly sha256: string;
  readonly promise: Promise<string>;
  readonly settle: { resolve(url: string): void; reject(error: ImageLoadError): void };
  requestId: string | null;
  attempt: number;
  timer: unknown;
  /** Reassembly state of the answer in flight. */
  parts: Uint8Array[];
  received: number;
  mime: string | null;
  total: number;
  count: number;
  done: boolean;
}

export function createImageLoader(options: ImageLoaderOptions): ImageLoader {
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
  const timeoutMs = options.timeoutMs ?? 120_000;
  const retryDelays = options.retryDelaysMs ?? [3_000, 10_000, 30_000];
  const timers = options.timers ?? { set: (callback, ms) => setTimeout(callback, ms), clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) };
  const create = options.createObjectURL ?? ((blob: Blob): string => URL.createObjectURL(blob));
  const revoke = options.revokeObjectURL ?? ((url: string): void => URL.revokeObjectURL(url));

  const entries = new Map<string, Entry>();
  const byRequest = new Map<string, Entry>();
  const urls = new Set<string>();
  const waiting: Entry[] = [];
  let inFlight = 0;
  let counter = 0;
  let destroyed = false;

  const release = (entry: Entry): void => {
    if (entry.requestId !== null) {
      byRequest.delete(entry.requestId);
      entry.requestId = null;
      inFlight = Math.max(0, inFlight - 1);
    }
    if (entry.timer !== null) timers.clear(entry.timer);
    entry.timer = null;
    entry.parts = [];
    entry.received = 0;
    entry.mime = null;
  };

  const fail = (entry: Entry, error: ImageLoadError): void => {
    if (entry.done) return;
    entry.done = true;
    release(entry);
    // A failed hash is forgotten, so a later request (the note reopened, the node edited) asks again.
    if (entries.get(entry.sha256) === entry) entries.delete(entry.sha256);
    entry.settle.reject(error);
    pump();
  };

  const start = (entry: Entry): void => {
    const requestId = `img-${++counter}`;
    entry.requestId = requestId;
    entry.parts = [];
    entry.received = 0;
    entry.mime = null;
    byRequest.set(requestId, entry);
    inFlight++;
    entry.timer = timers.set(() => fail(entry, new ImageLoadError('timeout', 'native did not answer in time')), timeoutMs);
    try {
      options.request({ type: 'image-request', requestId, sha256: entry.sha256 });
    } catch {
      fail(entry, new ImageLoadError('unavailable', 'the request could not be sent'));
    }
  };

  function pump(): void {
    while (!destroyed && inFlight < maxConcurrent && waiting.length > 0) {
      const next = waiting.shift()!;
      if (!next.done) start(next);
    }
  }

  const retryOrFail = (entry: Entry, error: ImageLoadError): void => {
    // A picture just added from this phone is `not-attached` until sync brings its row and `not-cached` until the download finishes: both are worth asking about again.
    const delay = error.reason === 'not-cached' || error.reason === 'not-attached' ? retryDelays[entry.attempt] : undefined;
    if (delay === undefined) return fail(entry, error);
    entry.attempt++;
    release(entry);
    entry.timer = timers.set(() => {
      entry.timer = null;
      if (entry.done || destroyed) return;
      waiting.push(entry);
      pump();
    }, delay);
    pump();
  };

  const finish = (entry: Entry): void => {
    const bytes = new Uint8Array(entry.total);
    let at = 0;
    for (const part of entry.parts) {
      bytes.set(part, at);
      at += part.byteLength;
    }
    // Re-typed from the bytes and held to the PD-236 limits again: the type native claimed is a hint, never the rule.
    const header = sniffImageHeader(bytes);
    const check = validateImageFile({ name: 'image', size: bytes.byteLength, type: '' }, bytes);
    if (header === null || !check.ok) return fail(entry, new ImageLoadError('type', 'the bytes are not a supported picture'));
    let url: string;
    try {
      url = create(new Blob([bytes as BlobPart], { type: header.mediaType }));
    } catch {
      return fail(entry, new ImageLoadError('unavailable', 'a picture URL could not be made'));
    }
    entry.done = true;
    release(entry);
    urls.add(url);
    entry.settle.resolve(url);
    pump();
  };

  const onData = (entry: Entry, message: Extract<ImageReply, { type: 'image-data' }>): void => {
    if (message.sha256 !== entry.sha256 || !(BRIDGE_IMAGE_TYPES as readonly string[]).includes(message.mime)) return fail(entry, new ImageLoadError('invalid', 'the answer does not match the request'));
    if (message.index === 0) {
      if (entry.mime !== null) return fail(entry, new ImageLoadError('invalid', 'a second first chunk'));
      if (message.totalBytes > BRIDGE_IMAGE_MAX_BYTES) return fail(entry, new ImageLoadError('too-large', 'the picture is over the size limit'));
      entry.mime = message.mime;
      entry.total = message.totalBytes;
      entry.count = message.count;
    }
    // Chunks come in order and agree with the first one; anything else is dropped as a broken answer.
    if (entry.mime === null || message.index !== entry.parts.length || message.mime !== entry.mime || message.totalBytes !== entry.total || message.count !== entry.count) {
      return fail(entry, new ImageLoadError('invalid', 'the chunks are out of order'));
    }
    let bytes: Uint8Array;
    try {
      bytes = bytesOf(message.dataBase64);
    } catch {
      return fail(entry, new ImageLoadError('invalid', 'a chunk is not valid base64'));
    }
    entry.received += bytes.byteLength;
    if (entry.received > entry.total) return fail(entry, new ImageLoadError('invalid', 'more bytes than announced'));
    entry.parts.push(bytes);
    if (entry.parts.length === entry.count) {
      if (entry.received !== entry.total) return fail(entry, new ImageLoadError('invalid', 'fewer bytes than announced'));
      finish(entry);
    }
  };

  const clearAll = (reason: ImageLoadError): void => {
    const open = [...entries.values()];
    entries.clear();
    for (const entry of open) {
      if (!entry.done) {
        entry.done = true;
        release(entry);
        entry.settle.reject(reason);
      }
    }
    byRequest.clear();
    waiting.length = 0;
    inFlight = 0;
    for (const url of urls) {
      try {
        revoke(url);
      } catch {
        // a URL that is already gone is fine
      }
    }
    urls.clear();
  };

  return {
    resolve(sha256) {
      if (destroyed) return Promise.reject(new ImageLoadError('closed', 'the editor was closed'));
      if (!SHA256.test(sha256)) return Promise.reject(new ImageLoadError('invalid', 'not a SHA-256'));
      const known = entries.get(sha256);
      if (known) return known.promise;
      let settle!: Entry['settle'];
      const promise = new Promise<string>((resolve, reject) => {
        settle = { resolve, reject };
      });
      // A rejection nobody listens to (the node was removed before the answer) is not an unhandled one.
      promise.catch(() => undefined);
      const entry: Entry = { sha256, promise, settle, requestId: null, attempt: 0, timer: null, parts: [], received: 0, mime: null, total: 0, count: 0, done: false };
      entries.set(sha256, entry);
      waiting.push(entry);
      pump();
      return promise;
    },
    receive(message) {
      const entry = byRequest.get(message.requestId);
      if (!entry || entry.done) return;
      if (message.type === 'image-error') return retryOrFail(entry, new ImageLoadError(message.reason, `native answered ${message.reason}`));
      onData(entry, message);
    },
    reset: () => clearAll(new ImageLoadError('closed', 'the note was closed')),
    destroy() {
      destroyed = true;
      clearAll(new ImageLoadError('closed', 'the editor was closed'));
    },
  };
}
