import { HubApiError, UploadAbandonedError, isHubTransferredError, uploadFileResumable, type HubClient, type UploadSource } from '@dude-devtools/api-client';
import type { SaveSphereCaptureEnvelope, SaveSphereCaptureResponse } from '@dude-devtools/contracts/hub';
import { isCaptureQueueDue, nextCaptureQueueWake, reduceCaptureQueue, type CaptureQueueEvent, type CaptureQueueFailure, type CaptureQueueStatus } from '@dude-devtools/savesphere/capture-queue';
import { MobileHubError } from '../../hub/types';
import { isCaptureTextTooLarge, toWireEnvelope, type FailedMarker } from './format';
import type { CaptureQueueStore, QueuedCapture } from './store';

/**
 * The foreground drain of the Android capture queue (32-SS3, Milestone 902, PD-184, PD-186). It takes the captures the store holds, oldest first, one at a time: each staged file goes through
 * the portable resumable upload client over the streaming file-range transport (the file never enters JavaScript; the session id is kept in `upload-state.json`, so a kill or a dropped
 * connection resumes the same session), then the envelope is posted with the SAME idempotency key on every attempt. ANY 2xx is done, `duplicate: true` included, and only then is the
 * capture's directory removed.
 *
 * Failures follow PD-186 and the shared state machine (`reduceCaptureQueue`, backoff 5 s to 6 h, 20 attempts):
 * - a 401 or 403 (and a device that cannot prove itself, or whose Hub moved on) STOPS the pass and keeps the queue; nothing is counted and no capture is marked failed, because only the
 *   app can repair a device-level refusal;
 * - a network failure, 408, 425, 429 or 5xx backs off and stops the pass (the cause is shared); a lost upload session is dropped and retried;
 * - any other 4xx, a 413, a missing staged file or an oversized text makes THAT capture `failed` (`failed.json`) and the pass goes on; the owner Retries or Discards.
 *
 * It owns no timer, no AppState listener and no network monitor: the caller decides when to `drain` (app open, a new capture, the foreground, a wake at `nextWakeAt`) and may `abort` it when
 * the app leaves the foreground. PD-186 makes the Kotlin WorkManager job (Milestone 903) the one uploader for the same directory once it exists; the screen must call one or the other,
 * never both. This runner is the foreground path and the proof of the protocol until then; it never logs content, paths or tokens.
 */

/** Why a pass could not make progress. The inbox shows a fixed sentence for each. */
export type CaptureBlockReason = 'offline' | 'not-enrolled' | 'device-refused' | 'category-off' | 'hub-unavailable';
export const CAPTURE_BLOCK_MESSAGES: Record<CaptureBlockReason, string> = {
  offline: 'The Hub cannot be reached. Captures wait on this phone and upload when it can.',
  'not-enrolled': 'This phone is not connected to a Hub, so captures wait here.',
  'device-refused': 'The Hub does not accept this device right now. Captures wait here; review the connection.',
  'category-off': 'SaveSphere is turned off for this device on the Hub, so captures wait here.',
  'hub-unavailable': 'The Hub changed or cannot be trusted right now. Captures wait here; review the connection.',
};

/** The part of the Hub the runner talks to (a fake in specs; `createDeviceCapturePort` in the app). */
export interface CaptureHubPort {
  /** Uploads ONE staged file and answers the completed session. `uploadId` resumes a session the runner kept; `onSession` reports a new one so it can be kept. */
  upload(file: {
    readonly filePath: string;
    readonly size: number;
    readonly name: string;
    readonly mime: string;
    readonly sha256: string | null;
    readonly uploadId: string | null;
    readonly onSession: (uploadId: string) => void;
    readonly signal: AbortSignal;
  }): Promise<{ readonly uploadId: string; readonly blobRef: string }>;
  capture(envelope: SaveSphereCaptureEnvelope): Promise<SaveSphereCaptureResponse>;
}

/** What `MobileDeviceSession` offers: a call with the device token. `authRetryOn403: false` keeps a 403 consent refusal from being mistaken for an expired token. */
export interface CaptureDeviceCaller {
  withToken<T>(fn: (api: HubClient, token: string) => Promise<T>, options?: { authRetryOn403?: boolean }): Promise<T>;
}
/** The two native facilities the port needs, injected so this module imports no native code (`fileRangeSource` and `fileRangeSha256` of `src/hub/native.ts`). */
export interface CaptureNativeUploads {
  source(pathOrUri: string, size: number): UploadSource;
  sha256Hex(bytes: Uint8Array): Promise<string>;
}

/** The production port: every call is a device-token call, and an expired token is repaired once by the session without losing the upload session id. */
export function createDeviceCapturePort(session: CaptureDeviceCaller, native: CaptureNativeUploads): CaptureHubPort {
  return {
    capture: (envelope) => session.withToken((api, token) => api.saveSphereCapture(token, envelope), { authRetryOn403: false }),
    upload: (file) => {
      // `withToken` may call this twice (a 401 repairs the token): the second call resumes the session the first one opened.
      let sessionId = file.uploadId;
      return session.withToken(
        async (api, token) => {
          const blob = await uploadFileResumable(api, native.source(file.filePath, file.size), {
            auth: token, name: file.name, mime: file.mime, ...(file.sha256 === null ? {} : { sha256: file.sha256 }), ...(sessionId === null ? {} : { uploadId: sessionId }),
            onSession: (opened) => { sessionId = opened.uploadId; file.onSession(opened.uploadId); }, signal: file.signal, sha256Hex: native.sha256Hex,
          });
          return { uploadId: blob.uploadId, blobRef: blob.blobRef };
        },
        { authRetryOn403: false },
      );
    },
  };
}

export interface CaptureQueueRunnerDeps {
  readonly store: CaptureQueueStore;
  readonly port: CaptureHubPort;
  /** This device's id, put in the envelope's source so the Hub can say where a capture came from. */
  readonly deviceId: () => string | null;
  readonly now: () => number;
  /** 0..1, for the backoff jitter. */
  readonly random: () => number;
  /** False when the phone has no network: the pass stops before any attempt. Default: always true. */
  readonly online?: () => boolean;
  /** A reason the app already knows nothing can be sent (not enrolled, SaveSphere off for this device). Checked before every capture. */
  readonly gate?: () => CaptureBlockReason | null;
  /** A capture changed state or left the queue: the view reads the queue again. */
  readonly onChange?: () => void;
  /** A capture reached the Hub (any 2xx, the first receipt or a replay). */
  readonly onSaved?: (key: string, receipt: SaveSphereCaptureResponse) => void;
}

export interface DrainOptions {
  /** "Upload now": ignore the backoff of waiting captures (a failed capture still waits for Retry). */
  readonly force?: boolean;
}
export interface DrainResult {
  readonly sent: number;
  /** Captures that became `failed` in this pass. */
  readonly failed: number;
  /** Captures that failed in a way that may pass and wait for their next attempt. */
  readonly retrying: number;
  /** Why the pass stopped without trying everything, or null. Nothing blocked is counted against a capture. */
  readonly blocked: CaptureBlockReason | null;
  /** When the next waiting capture may be tried, or null. */
  readonly nextWakeAt: number | null;
}

type Verdict =
  | { readonly kind: 'blocked'; readonly reason: CaptureBlockReason }
  | { readonly kind: 'permanent'; readonly failure: Exclude<CaptureQueueFailure, 'gave-up'>; readonly code: string }
  | { readonly kind: 'retry'; readonly code: string; readonly dropUploads: boolean; readonly stop: boolean }
  | { readonly kind: 'aborted' };

const isAbort = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError';

/** Maps whatever the Hub layer threw to what the queue does about it. `step` says whether an upload or the capture post failed (a 404 means different things). */
export function classifyCaptureError(error: unknown, step: 'upload' | 'post', resumedUpload: boolean): Verdict {
  if (isAbort(error)) return { kind: 'aborted' };
  if (error instanceof UploadAbandonedError) return { kind: 'retry', code: 'upload-lost', dropUploads: true, stop: false };
  if (error instanceof MobileHubError) {
    switch (error.code) {
      case 'not-enrolled': return { kind: 'blocked', reason: 'not-enrolled' };
      case 'revoked': case 'key-unavailable': case 'key-rejected': return { kind: 'blocked', reason: 'device-refused' };
      default: return { kind: 'blocked', reason: 'hub-unavailable' };
    }
  }
  if (isHubTransferredError(error)) return { kind: 'blocked', reason: 'hub-unavailable' };
  if (error instanceof HubApiError) {
    const { status } = error;
    if (status === 401) return { kind: 'blocked', reason: 'device-refused' };
    if (status === 403) return { kind: 'blocked', reason: error.code === 'category-disabled' || error.reason === 'category-disabled' || /category/i.test(error.code) ? 'category-off' : 'device-refused' };
    if (status === 404 || status === 410) {
      // A resumed upload session the Hub no longer has, or a capture naming uploads it no longer has: start the uploads again. Any other 404 is a Hub without these routes.
      if ((step === 'upload' && resumedUpload) || (step === 'post' && error.reason === 'not-found')) return { kind: 'retry', code: 'upload-lost', dropUploads: true, stop: false };
      return { kind: 'blocked', reason: 'hub-unavailable' };
    }
    if (status === 405) return { kind: 'blocked', reason: 'hub-unavailable' };
    if (status === 413) return { kind: 'permanent', failure: 'too-large', code: 'too-large' };
    if (status === 409) return { kind: 'retry', code: 'conflict', dropUploads: step === 'upload', stop: false };
    if (status === 408 || status === 425 || status === 429) return { kind: 'retry', code: 'rate-limited', dropUploads: false, stop: true };
    if (status === 507) return { kind: 'retry', code: 'hub-full', dropUploads: false, stop: true };
    if (status >= 500) return { kind: 'retry', code: 'server-error', dropUploads: false, stop: true };
    return { kind: 'permanent', failure: 'refused', code: 'refused' };
  }
  // Anything else is the network (the Hub could not be reached, the connection broke): the cause is shared, so the pass stops.
  return { kind: 'retry', code: 'network', dropUploads: false, stop: true };
}

type Outcome = { kind: 'sent' } | { kind: 'failed' } | { kind: 'retry'; stop: boolean } | { kind: 'blocked'; reason: CaptureBlockReason } | { kind: 'aborted' } | { kind: 'gone' };

class Refusal extends Error {
  constructor(readonly failure: Exclude<CaptureQueueFailure, 'gave-up'>, readonly code: string) {
    super(code);
    this.name = 'CaptureRefusal';
  }
}

export class CaptureQueueRunner {
  private running: Promise<DrainResult> | null = null;
  private rerun = false;
  private rerunForce = false;
  private active: AbortController | null = null;

  constructor(private readonly deps: CaptureQueueRunnerDeps) {}

  /** Runs a pass. A call during a pass joins it: it is followed by one more pass, so a capture added meanwhile is not missed. */
  drain(options: DrainOptions = {}): Promise<DrainResult> {
    if (this.running !== null) {
      this.rerun = true;
      this.rerunForce ||= options.force === true;
      return this.running;
    }
    const run = this.run(options).finally(() => {
      this.running = null;
      this.active = null;
    });
    this.running = run;
    return run;
  }

  /** Stops the upload in flight (the app left the foreground). The capture stays queued and nothing is counted against it. */
  abort(): void {
    this.rerun = false;
    this.active?.abort();
  }

  private async run(options: DrainOptions): Promise<DrainResult> {
    let force = options.force === true;
    const total = { sent: 0, failed: 0, retrying: 0 };
    let last: DrainResult;
    do {
      this.rerun = false;
      last = await this.pass(force);
      total.sent += last.sent;
      total.failed += last.failed;
      total.retrying += last.retrying;
      force = this.rerunForce;
      this.rerunForce = false;
      if (last.blocked !== null) this.rerun = false;
    } while (this.rerun);
    return { ...last, ...total };
  }

  private async pass(force: boolean): Promise<DrainResult> {
    const { store } = this.deps;
    const result = { sent: 0, failed: 0, retrying: 0 };
    const wake = async (): Promise<number | null> => nextCaptureQueueWake((await store.scan()).captures.map((c) => c.status));
    if (!(this.deps.online?.() ?? true)) return { ...result, blocked: 'offline', nextWakeAt: await wake() };
    const due = (await store.scan()).captures.filter((capture) => isCaptureQueueDue(capture.status, this.deps.now(), force));
    for (const capture of due) {
      const gated = this.deps.gate?.() ?? null;
      if (gated !== null) return { ...result, blocked: gated, nextWakeAt: await wake() };
      if (!(this.deps.online?.() ?? true)) return { ...result, blocked: 'offline', nextWakeAt: await wake() };
      const outcome = await this.send(capture.key);
      if (outcome.kind === 'sent') result.sent += 1;
      else if (outcome.kind === 'failed') result.failed += 1;
      else if (outcome.kind === 'retry') {
        result.retrying += 1;
        if (outcome.stop) break;
      } else if (outcome.kind === 'blocked') return { ...result, blocked: outcome.reason, nextWakeAt: await wake() };
      else if (outcome.kind === 'aborted') return { ...result, blocked: null, nextWakeAt: await wake() };
    }
    return { ...result, blocked: null, nextWakeAt: await wake() };
  }

  private async transition(capture: QueuedCapture, event: CaptureQueueEvent): Promise<CaptureQueueStatus> {
    const next = reduceCaptureQueue(capture.status, event) ?? capture.status;
    await this.deps.store.setStatus(capture.key, next);
    this.deps.onChange?.();
    return next;
  }

  private async send(key: string): Promise<Outcome> {
    const { store, port } = this.deps;
    const fresh = await store.get(key);
    // Discarded (or already sent) since the scan.
    if (fresh === null || fresh.status.state === 'failed') return { kind: 'gone' };
    let capture = fresh;
    const controller = new AbortController();
    this.active = controller;
    let step: 'upload' | 'post' = 'upload';
    let resumed = false;
    let currentFile: string | null = null;
    // The upload-state writes of one capture run in order: a session id is kept the moment it exists, and `done` never overtakes it.
    let writes: Promise<void> = Promise.resolve();
    const keep = (relPath: string, record: { uploadId: string; done: boolean; blobRef?: string }): Promise<void> => (writes = writes.then(() => store.recordUpload(key, relPath, record)));
    try {
      if (isCaptureTextTooLarge(capture.envelope.text)) throw new Refusal('too-large', 'text-too-large');
      await this.transition(capture, { type: 'attempt-started' });
      capture = (await store.get(key)) ?? capture;
      const uploadIds: string[] = [];
      for (const file of capture.envelope.files) {
        const record = capture.uploads.uploads[file.relPath];
        if (record !== undefined && record.done) { uploadIds.push(record.uploadId); continue; }
        currentFile = file.relPath;
        // The staged copy must still be what was captured; if it is gone nothing can recover the bytes, so the capture fails for the owner to see.
        if ((await store.fileSize(key, file.relPath)) !== file.size) throw new Refusal('refused', 'staged-file-missing');
        resumed = record !== undefined;
        const uploaded = await port.upload({
          filePath: await store.filePath(key, file.relPath), size: file.size, name: file.name, mime: file.mime, sha256: file.sha256, uploadId: record?.uploadId ?? null,
          onSession: (uploadId) => { void keep(file.relPath, { uploadId, done: false }).catch(() => undefined); }, signal: controller.signal,
        });
        await keep(file.relPath, { uploadId: uploaded.uploadId, done: true, blobRef: uploaded.blobRef });
        uploadIds.push(uploaded.uploadId);
      }
      currentFile = null;
      step = 'post';
      // The SAME key on every attempt: a retry, or a replay after a lost answer, returns the first receipt (200, `duplicate: true`) and creates nothing new.
      const receipt = await port.capture(toWireEnvelope(capture.envelope, uploadIds, this.deps.deviceId()));
      // Any 2xx is done. The directory goes only now; if removing it fails the next pass posts the same key again and gets the replay.
      await store.remove(key).catch(() => undefined);
      this.deps.onChange?.();
      this.deps.onSaved?.(key, receipt);
      return { kind: 'sent' };
    } catch (error) {
      return await this.handleFailure(key, error, step, resumed, currentFile);
    } finally {
      if (this.active === controller) this.active = null;
    }
  }

  private async handleFailure(key: string, error: unknown, step: 'upload' | 'post', resumed: boolean, currentFile: string | null): Promise<Outcome> {
    const { store } = this.deps;
    const capture = await store.get(key).catch(() => null);
    // The owner discarded it (or it was sent) while the attempt ran.
    if (capture === null) return { kind: 'gone' };
    const verdict: Verdict = error instanceof Refusal ? { kind: 'permanent', failure: error.failure, code: error.code } : classifyCaptureError(error, step, resumed);
    if (verdict.kind === 'aborted' || verdict.kind === 'blocked') {
      // Nothing was sent that counts: the capture goes back to where it was.
      await this.transition(capture, { type: 'paused' });
      return verdict.kind === 'aborted' ? { kind: 'aborted' } : { kind: 'blocked', reason: verdict.reason };
    }
    if (verdict.kind === 'permanent') {
      const next = reduceCaptureQueue(capture.status, { type: 'refused', failure: verdict.failure }) ?? capture.status;
      const marker: FailedMarker = { failure: verdict.failure, code: verdict.code, at: this.deps.now(), ...(error instanceof HubApiError ? { status: error.status } : {}) };
      await store.markFailed(key, marker, next);
      this.deps.onChange?.();
      return { kind: 'failed' };
    }
    if (verdict.dropUploads) {
      if (currentFile !== null) await store.dropUpload(key, currentFile);
      else for (const relPath of Object.keys(capture.uploads.uploads)) await store.dropUpload(key, relPath);
    }
    await this.transition(capture, { type: 'attempt-failed', now: this.deps.now(), jitter: this.deps.random() });
    return { kind: 'retry', stop: verdict.stop };
  }
}
