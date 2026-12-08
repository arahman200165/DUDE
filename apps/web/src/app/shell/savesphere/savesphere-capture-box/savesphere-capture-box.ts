import { Component, ElementRef, afterNextRender, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  CAPTURE_LIMITS, CaptureKeyKeeper, buildCaptureDraft, captureKeyAction, captureSignature, captureStateLabel, classifyCaptureInput,
  type CaptureReceiptView, type WebCaptureChannel,
} from '../../../core/savesphere/savesphere-capture';
import { SaveSphereCaptureStore } from '../../../core/savesphere/savesphere-capture.store';
import { formatBytes } from '../../../core/savesphere/savesphere-view-model';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';

/** The tallest the box grows before it scrolls, in pixels. */
const MAX_HEIGHT = 160;

type BoxState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'saved'; readonly view: CaptureReceiptView }
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

let nextId = 0;

/**
 * `app-capture-box` -- the reusable SaveSphere capture field (32-SS3, Milestone 899 part B; PD-188): one line that grows, a pasted web address is saved as a bookmark, pasted or chosen files become file
 * items, Enter saves, Shift+Enter or Ctrl+Enter adds a line (`captureKeyAction`). It acknowledges at once (`pending upload` the moment Enter is pressed, in the live region) and keeps what was typed
 * until the Hub answers, so a failure (including being offline: this build has no queue yet, Milestone 900) loses nothing and Retry sends the same capture with the same idempotency key
 * (`CaptureKeyKeeper`). Everything goes through `SaveSphereCaptureStore` and the `CAPTURE_SUBMITTER`; the box never calls the port.
 */
@Component({
  selector: 'app-capture-box',
  imports: [RouterLink, StatusGlyph],
  templateUrl: './savesphere-capture-box.html',
})
export class SaveSphereCaptureBox {
  readonly channel = input<WebCaptureChannel>('quick');
  /** The visible placeholder; the accessible name is always "Capture to your SaveSphere inbox". */
  readonly placeholder = input('Capture: type a note, paste a link or a file');
  /** Puts the cursor in the box when it first renders (the capture page and the palette command). */
  readonly autofocus = input(false);
  /** Emitted after the Hub has the capture (the item id), so a page can react (the popup closes itself). */
  readonly saved = output<CaptureReceiptView>();

  protected readonly store = inject(SaveSphereCaptureStore);
  protected readonly id = `savesphere-capture-box-${nextId++}`;
  protected readonly text = signal('');
  protected readonly files = signal<readonly File[]>([]);
  protected readonly state = signal<BoxState>({ kind: 'idle' });
  private readonly keeper = new CaptureKeyKeeper();
  private readonly field = viewChild.required<ElementRef<HTMLTextAreaElement>>('field');

  protected readonly sending = computed(() => this.state().kind === 'pending');
  protected readonly savedView = computed(() => {
    const state = this.state();
    return state.kind === 'saved' ? state.view : null;
  });
  /** The sentence for a refusal: `invalid` is something to fix before sending, `failed` is a send that did not reach the Hub (the content is kept for Retry). */
  protected readonly problem = computed(() => {
    const state = this.state();
    return state.kind === 'failed' || state.kind === 'invalid' ? { failed: state.kind === 'failed', message: state.message } : null;
  });
  protected readonly hasContent = computed(() => this.text().trim() !== '' || this.files().length > 0);
  /** "Link" when the whole text is one web address, so the owner sees it will become a bookmark before pressing Enter. */
  protected readonly detected = computed(() => (classifyCaptureInput(this.text()).url === undefined ? null : 'Link: saved as a bookmark'));
  protected readonly pendingLabel = captureStateLabel('pending-upload');
  protected readonly savedLabel = captureStateLabel('saved-to-hub');
  protected readonly failedLabel = captureStateLabel('failed');
  protected readonly fileRows = computed(() => this.files().map((file, index) => ({ index, name: file.name === '' ? 'Pasted file' : file.name, size: formatBytes(file.size) })));
  protected readonly progress = computed(() => {
    const progress = this.store.progress();
    if (progress === null || !this.sending()) return null;
    const percent = progress.totalBytes === 0 ? 0 : Math.round((progress.receivedBytes / progress.totalBytes) * 100);
    return `Uploading file ${progress.fileIndex + 1} of ${progress.fileCount}, ${percent}%`;
  });

  constructor() {
    afterNextRender(() => {
      if (this.autofocus()) this.focus();
    });
  }

  focus(): void {
    this.field().nativeElement.focus();
  }

  protected onInput(event: Event): void {
    const area = event.target as HTMLTextAreaElement;
    this.text.set(area.value);
    if (this.state().kind === 'saved') this.state.set({ kind: 'idle' });
    this.grow(area);
  }

  protected onKeydown(event: KeyboardEvent): void {
    const action = captureKeyAction(event);
    if (action === 'none') return;
    event.preventDefault();
    if (action === 'submit') {
      void this.submit();
      return;
    }
    // A textarea only breaks the line for Shift+Enter by itself: Ctrl+Enter and Cmd+Enter are inserted by hand.
    const area = event.target as HTMLTextAreaElement;
    area.setRangeText('\n', area.selectionStart, area.selectionEnd, 'end');
    this.text.set(area.value);
    this.grow(area);
  }

  protected onPaste(event: ClipboardEvent): void {
    const pasted = Array.from(event.clipboardData?.files ?? []);
    if (pasted.length === 0) return;
    // Text on the clipboard alongside a file (a cell copied from a sheet) pastes as text; a bare file or image is added as a file.
    if ((event.clipboardData?.getData('text/plain') ?? '') !== '') return;
    event.preventDefault();
    this.addFiles(pasted);
  }

  protected pick(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.addFiles(Array.from(input.files ?? []));
    input.value = '';
  }

  private addFiles(added: readonly File[]): void {
    this.files.update((current) => [...current, ...added].slice(0, CAPTURE_LIMITS.files));
    if (this.state().kind !== 'pending') this.state.set({ kind: 'idle' });
  }

  protected removeFile(index: number): void {
    this.files.update((current) => current.filter((_, i) => i !== index));
  }

  /** Saves what is in the box. A repeat press while it is being sent does nothing; after a failure the same press is the Retry. */
  async submit(): Promise<void> {
    if (this.sending()) return;
    const files = this.files();
    const fields = { text: this.text() };
    const built = buildCaptureDraft(fields, files.length, { channel: this.channel(), key: this.keeper.keyFor(captureSignature({ text: this.text().trim() }, files)) });
    if (!built.ok) {
      this.state.set({ kind: 'invalid', message: built.message });
      return;
    }
    // The acknowledgement: `pending upload` is on screen before the first byte is sent.
    this.state.set({ kind: 'pending' });
    const result = await this.store.submit(built.draft, files);
    if (!result.ok) {
      this.state.set({ kind: 'failed', message: result.message });
      return;
    }
    this.keeper.reset();
    this.text.set('');
    this.files.set([]);
    this.field().nativeElement.value = '';
    this.grow(this.field().nativeElement);
    this.state.set({ kind: 'saved', view: result.view });
    this.saved.emit(result.view);
    this.focus();
  }

  private grow(area: HTMLTextAreaElement): void {
    area.style.height = '';
    if (area.scrollHeight > area.clientHeight) area.style.height = `${Math.min(area.scrollHeight + (area.offsetHeight - area.clientHeight), MAX_HEIGHT)}px`;
  }
}
