import { Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { isCaptureDrag, planDrop } from '../../../core/savesphere/savesphere-capture-drop';
import { SaveSphereCaptureStore } from '../../../core/savesphere/savesphere-capture.store';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';

/**
 * The SaveSphere drop zone (32-SS3, Milestone 899 part B; PD-188): mounted once on each SaveSphere view that is a capture destination (the library and the inbox), it listens on the document while the
 * view is open, shows a full-view overlay while files, a link or text are dragged over the window, and on a drop captures them through `SaveSphereCaptureStore.submitDrop` (a file item per file, a
 * bookmark per link, a note for text; channel `drop`). A drag into a text field is left to the browser (text inserted there), a drag the zone does not take is untouched, and nothing is read as HTML.
 * The result is said once in the polite live region below. The desktop `GlobalDropRouter` is separate and desktop-only (Milestone 901). Hub web only: elsewhere the zone does nothing.
 */
@Component({
  selector: 'app-savesphere-drop-zone',
  imports: [RouterLink, StatusGlyph],
  host: {
    '(document:dragenter)': 'onDragEnter($event)',
    '(document:dragover)': 'onDragOver($event)',
    '(document:dragleave)': 'onDragLeave($event)',
    '(document:drop)': 'onDrop($event)',
  },
  templateUrl: './savesphere-drop-zone.html',
})
export class SaveSphereDropZone {
  protected readonly store = inject(SaveSphereCaptureStore);
  protected readonly dragging = signal(false);
  /** Enter and leave events fire for every element crossed; the overlay stays up while the count of entered elements is above zero. */
  private depth = 0;

  private takes(event: DragEvent): boolean {
    if (!this.store.available || !isCaptureDrag(event.dataTransfer?.types)) return false;
    // Text dragged into a field belongs to the field.
    const target = event.target;
    return !(target instanceof Element && target.closest('input, textarea, [contenteditable="true"]') !== null && !(event.dataTransfer?.types ?? []).includes('Files'));
  }

  protected onDragEnter(event: DragEvent): void {
    if (!this.takes(event)) return;
    this.depth += 1;
    this.dragging.set(true);
  }

  protected onDragOver(event: DragEvent): void {
    if (!this.takes(event)) return;
    // Without this the browser opens a dropped file instead of delivering the drop.
    event.preventDefault();
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy';
  }

  protected onDragLeave(event: DragEvent): void {
    if (!this.dragging()) return;
    this.depth = Math.max(0, this.depth - 1);
    if (this.depth === 0 || event.relatedTarget === null) {
      this.depth = 0;
      this.dragging.set(false);
    }
  }

  protected onDrop(event: DragEvent): void {
    if (!this.takes(event)) return;
    event.preventDefault();
    this.depth = 0;
    this.dragging.set(false);
    const data = event.dataTransfer;
    if (data === null) return;
    const entries = Array.from(data.items ?? []).map((item) => (item.kind === 'file' ? item.webkitGetAsEntry?.() : null));
    const directories = entries.filter((entry) => entry?.isDirectory === true).length;
    // A folder appears in `files` as a placeholder with no bytes: it is counted above and left out here.
    const files = Array.from(data.files ?? []).filter((_, index) => entries[index]?.isDirectory !== true);
    const plan = planDrop({ files, uriList: data.getData('text/uri-list'), text: data.getData('text/plain'), directories });
    void this.store.submitDrop(plan.items, plan.skipped);
  }
}
