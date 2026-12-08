import { Injectable, computed, inject, signal } from '@angular/core';
import {
  buildCaptureDraft, captureReceiptView, describeCaptureBatch, isCaptureQueued, newIdempotencyKey,
  type CaptureDraft, type CaptureReceipt, type CaptureReceiptView, type CaptureUploadProgress,
} from './savesphere-capture';
import { CAPTURE_SUBMITTER } from './savesphere-capture-submitter.token';
import type { DropItem } from './savesphere-capture-drop';
import { SAVESPHERE_ERROR_MESSAGES, mapSaveSphereError } from './savesphere-errors';
import { SaveSphereInboxStore } from './savesphere-inbox.store';
import { SAVESPHERE } from './savesphere.token';

export type CaptureResult =
  /** `receipt` is null when the capture is in the durable queue (`locally saved`) and the Hub has not answered yet; `view.state` says which. */
  | { readonly ok: true; readonly receipt: CaptureReceipt | null; readonly view: CaptureReceiptView }
  | { readonly ok: false; readonly message: string };

/** One line for the polite live region (`aria-live`) of the drop overlay and the capture surfaces. A fixed sentence plus, for a single saved item, the link to it. */
export interface CaptureNotice {
  readonly kind: 'info' | 'error';
  readonly text: string;
  readonly itemId?: string;
}

/**
 * The web capture surfaces' shared state (32-SS3, Milestone 899 part B): how many captures are being sent, the upload progress, the last notice and the one place that submits through the
 * `CAPTURE_SUBMITTER` and refreshes the inbox count and list afterwards. It keeps no content (a draft lives in the surface that made it so a retry reuses its key) and persists nothing itself: on the Hub
 * web build the submitter is the Milestone 900 encrypted queue, which answers `locally saved` at once and refreshes the inbox itself when a capture reaches the Hub. `available` is false outside Hub web, where no surface is rendered.
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereCaptureStore {
  private readonly submitter = inject(CAPTURE_SUBMITTER);
  private readonly inbox = inject(SaveSphereInboxStore);
  private readonly port = inject(SAVESPHERE);

  readonly available: boolean = this.port.available && this.port.capabilities.inbox;

  private readonly inFlight = signal(0);
  private readonly progressState = signal<CaptureUploadProgress | null>(null);
  private readonly noticeState = signal<CaptureNotice | null>(null);

  readonly busy = computed(() => this.inFlight() > 0);
  /** The latest upload progress while a capture with files is being sent, else null. */
  readonly progress = this.progressState.asReadonly();
  readonly notice = this.noticeState.asReadonly();

  dismissNotice(): void {
    this.noticeState.set(null);
  }

  /** Sends one capture. Never throws: a refusal, an outage and being offline all come back as `{ ok: false, message }` with a fixed sentence. A success refreshes the inbox. */
  async submit(draft: CaptureDraft, files: readonly File[] = []): Promise<CaptureResult> {
    if (!this.available) return { ok: false, message: SAVESPHERE_ERROR_MESSAGES.unavailable };
    this.inFlight.update((n) => n + 1);
    try {
      const answer = await this.submitter.submit(draft, files, { onProgress: (progress) => this.progressState.set(progress) });
      if (isCaptureQueued(answer)) return { ok: true, receipt: null, view: captureReceiptView(answer) };
      this.refreshInbox();
      return { ok: true, receipt: answer, view: captureReceiptView(answer) };
    } catch (error) {
      return { ok: false, message: mapSaveSphereError(error).message };
    } finally {
      this.inFlight.update((n) => n - 1);
      if (this.inFlight() === 0) this.progressState.set(null);
    }
  }

  /**
   * Sends one capture per dropped item, one after another (files are large and the Hub's upload route is the bottleneck), and says the result once. A single saved item links to it; a failure
   * names how many did not go and keeps nothing (a drop is not a queue: the owner drops it again).
   */
  async submitDrop(items: readonly DropItem[], skipped = 0): Promise<void> {
    if (items.length === 0) {
      if (skipped > 0) this.noticeState.set({ kind: 'error', text: 'Folders cannot be captured. Drop the files inside, or a zip of the folder.' });
      return;
    }
    let saved = 0;
    let queued = 0;
    let failed = 0;
    let last: CaptureResult | null = null;
    let firstError: string | null = null;
    for (const item of items) {
      const draft = buildCaptureDraft(
        item.kind === 'text' ? { text: item.text } : item.kind === 'url' ? { link: item.url } : {},
        item.kind === 'file' ? 1 : 0,
        { channel: 'drop', key: newIdempotencyKey() },
      );
      const result: CaptureResult = draft.ok ? await this.submit(draft.draft, item.kind === 'file' ? [item.file] : []) : { ok: false, message: draft.message };
      if (result.ok) {
        if (result.receipt === null) queued += 1;
        else saved += 1;
      } else {
        failed += 1;
        firstError ??= result.message;
      }
      last = result;
    }
    const summary = describeCaptureBatch(saved, failed, queued);
    const skippedNote = skipped > 0 ? ` ${skipped} ${skipped === 1 ? 'item was' : 'items were'} skipped (folders and anything past the limits).` : '';
    if (failed === 0) {
      this.noticeState.set({ kind: 'info', text: `${summary}${skippedNote}`, ...(saved === 1 && queued === 0 && last?.ok === true && last.receipt !== null ? { itemId: last.receipt.itemId } : {}) });
    } else {
      this.noticeState.set({ kind: 'error', text: `${summary}${firstError === null ? '' : ` ${firstError}`}${skippedNote}` });
    }
  }

  /** The inbox page, its badge and the Home panel read the Hub; after a capture the count (always) and a list that is already on screen are read again, quietly. */
  private refreshInbox(): void {
    if (!this.inbox.available) return;
    void this.inbox.refreshCount();
    if (this.inbox.status() === 'loaded') void this.inbox.load(true);
  }
}
