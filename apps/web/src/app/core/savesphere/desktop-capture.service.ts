import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { inject as injectPlatformBridge } from '@angular/core';
import { PLATFORM_BRIDGE } from '../platform/platform-bridge.adapter';
import type { DropItem } from './savesphere-capture-drop';
import { isCaptureDrag } from './savesphere-capture-drop';

/** The routes whose drop is a capture: the SaveSphere destination, except the vault (a capture is an inbox item and never goes into the vault, PD-184). */
export const isSaveSphereDropRoute = (url: string): boolean => /^\/savesphere(?:[/?#]|$)/.test(url) && !/^\/savesphere\/vault(?:[/?#]|$)/.test(url);

const CAPTURE_ERROR_SENTENCES: Readonly<Record<string, string>> = {
  'file-unreadable': 'A file could not be read, so it was not captured.',
  'too-large': 'A file is too large to capture here.',
  'queue-full': 'The capture queue is full. Wait for it to upload, or discard some captures.',
  unavailable: 'Capture is not available right now.',
  empty: 'There was nothing to capture.',
};

/**
 * The desktop `GlobalDropRouter`'s SaveSphere target (32-SS3, Milestone 901, PD-188): while the SaveSphere destination is the active route, a drop of files, links or text on the DUDE window is
 * a capture (channel `drop`) written to the Device Agent's queue through `window.dude.capture`, instead of being routed to a tool. It is `locally saved` at once and uploads when the Hub is
 * reachable; this service only plans the drop and words the result. Desktop only (the bridge exists only there), never the vault, and never when a tool's own drop target took the event
 * (the router checks that first). The renderer passes `File` objects: the preload resolves their paths, and main and the Agent re-validate them.
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereDesktopCapture {
  private readonly bridge = injectPlatformBridge(PLATFORM_BRIDGE);
  private readonly router = inject(Router);

  /** True when drops should be captured: the desktop capture bridge exists and the SaveSphere destination is showing. */
  active(): boolean {
    return this.bridge.get()?.capture !== undefined && isSaveSphereDropRoute(this.router.url);
  }

  /** True for a drag this target takes (files, a link or text), except text dragged into a field, which belongs to the field. */
  takes(types: readonly string[] | DOMStringList | null | undefined, target: EventTarget | null): boolean {
    if (!this.active() || !isCaptureDrag(types)) return false;
    const hasFiles = Array.from((types ?? []) as ArrayLike<string>).includes('Files');
    return hasFiles || !(target instanceof Element && target.closest('input, textarea, [contenteditable="true"]') !== null);
  }

  /** Captures every item (one capture per file, one per link, one for text) and returns one sentence for the polite live region. */
  async submitDrop(items: readonly DropItem[], skipped: number): Promise<string> {
    const capture = this.bridge.get()?.capture;
    if (capture === undefined) return CAPTURE_ERROR_SENTENCES['unavailable'];
    let saved = 0;
    let failed = 0;
    let firstError: string | null = null;
    let hold: string | null = null;
    for (const item of items) {
      const draft = item.kind === 'url' ? { channel: 'drop' as const, url: item.url } : item.kind === 'text' ? { channel: 'drop' as const, text: item.text } : { channel: 'drop' as const };
      try {
        const result = await capture.submit(draft, item.kind === 'file' ? [item.file] : []);
        if (result.ok) {
          saved += 1;
          hold ??= result.result.message;
        } else {
          failed += 1;
          firstError ??= CAPTURE_ERROR_SENTENCES[result.error.code] ?? 'The capture could not be saved.';
        }
      } catch {
        failed += 1;
        firstError ??= 'The capture could not be saved.';
      }
    }
    const parts: string[] = [];
    if (saved > 0) parts.push(`Saved ${saved} ${saved === 1 ? 'capture' : 'captures'} on this device for your SaveSphere inbox.`);
    if (hold !== null && saved > 0) parts.push(hold);
    if (failed > 0) parts.push(`${failed} could not be saved. ${firstError ?? ''}`.trim());
    if (skipped > 0) parts.push(`${skipped} ${skipped === 1 ? 'item was' : 'items were'} skipped (folders and anything past the limits).`);
    return parts.length > 0 ? parts.join(' ') : 'There was nothing to capture.';
  }
}
