import { Component, computed, inject, signal } from '@angular/core';
import { CAPTURE_QUEUE_VIEW, describeQueue, queueStateLabel, type CaptureQueueEntry } from '../../../core/savesphere/savesphere-capture-queue';
import { formatBytes, formatRelativeTime } from '../../../core/savesphere/savesphere-view-model';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';

/**
 * "Waiting to upload" (32-SS3, Milestone 899, PD-183, PD-184): the captures still in this browser's durable queue, above the inbox list, in the PD-164 vocabulary (`locally saved`, `pending upload`,
 * `failed`). It renders from the injectable `CaptureQueueView` and draws nothing at all while the queue is empty, so a build with no queue (everything before Milestone 900) shows no section.
 * Retry and Discard appear only when the queue provides them; Discard drops a capture that never reached the Hub, so it takes two clicks.
 */
@Component({
  selector: 'app-savesphere-capture-queue',
  imports: [StatusGlyph],
  templateUrl: './savesphere-capture-queue.html',
})
export class SaveSphereCaptureQueue {
  private readonly queue = inject(CAPTURE_QUEUE_VIEW);

  protected readonly rows = computed(() =>
    this.queue.entries().map((entry) => ({
      entry,
      state: queueStateLabel(entry.state),
      glyph: entry.state === 'failed' ? ('error' as const) : ('info' as const),
      captured: formatRelativeTime(entry.capturedAt, Date.now()),
      size: entry.bytes === undefined ? null : formatBytes(entry.bytes),
    })),
  );
  protected readonly summary = computed(() => describeQueue(this.queue.entries()));
  protected readonly canRetry = this.queue.retry !== undefined;
  protected readonly canDiscard = this.queue.discard !== undefined;

  protected retry(entry: CaptureQueueEntry): void {
    this.queue.retry?.(entry.key);
  }

  /** The key whose Discard is waiting for its second click: dropping a capture that never reached the Hub is not undoable, so it is two steps. */
  protected readonly confirming = signal<string | null>(null);

  protected discard(entry: CaptureQueueEntry): void {
    if (this.confirming() !== entry.key) {
      this.confirming.set(entry.key);
      return;
    }
    this.confirming.set(null);
    this.queue.discard?.(entry.key);
  }

  protected cancelDiscard(): void {
    this.confirming.set(null);
  }
}
