import { DOCUMENT } from '@angular/common';
import { Component, ElementRef, Injector, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import {
  CAPTURE_LIMITS, CaptureKeyKeeper, buildCaptureDraft, captureSignature, captureStateLabel, isSharedKey, parseCapturePrefill, shareErrorMessage, sharedCaptureView,
  type CaptureReceiptView, type CapturePrefill,
} from '../../../core/savesphere/savesphere-capture';
import { SaveSphereCaptureStore } from '../../../core/savesphere/savesphere-capture.store';
import { formatBytes } from '../../../core/savesphere/savesphere-view-model';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';
import { SaveSphereBookmarkletPanel } from '../savesphere-bookmarklet-panel/savesphere-bookmarklet-panel';

/** How long a popup shows its receipt before it closes itself. */
export const POPUP_CLOSE_DELAY_MS = 1500;

type PageState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'saved'; readonly view: CaptureReceiptView }
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * `/savesphere/capture` -- the Hub's own capture page (32-SS3, Milestone 899 part B; PD-188, PD-189): the full form the bookmarklet opens (`?url=&title=&text=&popup=1`), and the page the Milestone 900
 * share target lands on. A link, a text, an optional title, files (choose or drop) and an optional remark of the owner's own; Save posts through `SaveSphereCaptureStore` and shows the receipt in the
 * PD-164 vocabulary with a link into the inbox. The address is untrusted: `parseCapturePrefill` cleans, cuts and refuses what it should, and every value goes only into a form field or a text node. A popup
 * (`?popup=1` or `window.opener`) uses a compact layout and closes itself a moment after a success, and only then. The page sets no frame or header policy of its own: the Hub's remain as they are.
 */
@Component({
  selector: 'app-savesphere-capture-page',
  imports: [RouterLink, StatusGlyph, SaveSphereBookmarkletPanel],
  templateUrl: './savesphere-capture-page.html',
})
export class SaveSphereCapturePage {
  protected readonly store = inject(SaveSphereCaptureStore);
  private readonly document = inject(DOCUMENT);
  private readonly route = inject(ActivatedRoute);
  private readonly injector = inject(Injector);

  protected readonly prefill: CapturePrefill = this.readPrefill();
  /** A popup from the bookmarklet (`?popup=1`, or a window that has an opener): compact layout, and it closes itself after a success. */
  protected readonly popup: boolean = this.prefill.popup || this.document.defaultView?.opener != null;

  protected readonly link = signal(this.prefill.url);
  protected readonly title = signal(this.prefill.title);
  protected readonly text = signal(this.prefill.text);
  protected readonly remark = signal('');
  protected readonly files = signal<readonly File[]>([]);
  protected readonly state = signal<PageState>(this.readSharedState());
  /** `?share-error=<code>`: the Hub worker could not keep a share. A fixed sentence for the closed code (nothing the sender wrote), shown with the empty form. */
  protected readonly shareError: string | null = this.readShareError();
  protected readonly dragging = signal(false);

  private readonly keeper = new CaptureKeyKeeper();
  private readonly textField = viewChild<ElementRef<HTMLTextAreaElement>>('textField');
  private readonly remarkField = viewChild<ElementRef<HTMLTextAreaElement>>('remarkField');

  protected readonly sending = computed(() => this.state().kind === 'pending');
  protected readonly savedView = computed(() => {
    const state = this.state();
    return state.kind === 'saved' ? state.view : null;
  });
  protected readonly problem = computed(() => {
    const state = this.state();
    return state.kind === 'failed' || state.kind === 'invalid' ? { failed: state.kind === 'failed', message: state.message } : null;
  });
  protected readonly pendingLabel = captureStateLabel('pending-upload');
  protected readonly failedLabel = captureStateLabel('failed');
  protected readonly fileRows = computed(() => this.files().map((file, index) => ({ index, name: file.name === '' ? 'Unnamed file' : file.name, size: formatBytes(file.size) })));
  protected readonly notes = computed(() => {
    const notes: string[] = [];
    if (this.prefill.urlIgnored) notes.push('The address sent with this page was not a web link, so it was left out.');
    if (this.prefill.truncated) notes.push('The selected text was very long and was cut.');
    return notes;
  });
  protected readonly textLimit = CAPTURE_LIMITS.text;

  constructor() {
    afterNextRender(() => {
      // With a page already filled in, the owner most likely wants to add a remark; otherwise to type.
      const target = this.prefill.url !== '' || this.prefill.text !== '' ? this.remarkField() : this.textField();
      target?.nativeElement.focus();
    });
  }

  /** `?shared=<key>`: the share-target worker kept a share in the encrypted queue and sent the browser here. The queue takes it from there (it claims the entry and uploads it), so this is its receipt. */
  private readSharedState(): PageState {
    return isSharedKey(this.route.snapshot.queryParamMap.get('shared')) ? { kind: 'saved', view: sharedCaptureView() } : { kind: 'idle' };
  }

  private readShareError(): string | null {
    const code = this.route.snapshot.queryParamMap.get('share-error');
    return code === null ? null : shareErrorMessage(code);
  }

  private readPrefill(): CapturePrefill {
    const query = this.route.snapshot.queryParamMap;
    const params = new URLSearchParams();
    for (const name of ['url', 'title', 'text', 'popup']) {
      const value = query.get(name);
      if (value !== null) params.set(name, value);
    }
    return parseCapturePrefill(params);
  }

  protected onField(target: { set(value: string): void }, event: Event): void {
    target.set((event.target as HTMLInputElement | HTMLTextAreaElement).value);
    if (this.state().kind === 'invalid') this.state.set({ kind: 'idle' });
  }

  protected pick(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.addFiles(Array.from(input.files ?? []));
    input.value = '';
  }

  protected onDragOver(event: DragEvent): void {
    if (!(event.dataTransfer?.types ?? []).includes('Files')) return;
    event.preventDefault();
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy';
    this.dragging.set(true);
  }

  protected onDragLeave(event: DragEvent): void {
    const zone = event.currentTarget as HTMLElement;
    if (!(event.relatedTarget instanceof Node) || !zone.contains(event.relatedTarget)) this.dragging.set(false);
  }

  protected onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(false);
    this.addFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  private addFiles(added: readonly File[]): void {
    this.files.update((current) => [...current, ...added].slice(0, CAPTURE_LIMITS.files));
  }

  protected removeFile(index: number): void {
    this.files.update((current) => current.filter((_, i) => i !== index));
  }

  protected async save(): Promise<void> {
    if (this.sending()) return;
    const files = this.files();
    const fields = { link: this.link(), text: this.text(), title: this.title(), remark: this.remark() };
    const signature = captureSignature({ text: fields.text.trim(), url: fields.link.trim(), title: fields.title.trim(), remark: fields.remark.trim() }, files);
    const built = buildCaptureDraft(fields, files.length, { channel: this.prefill.url !== '' || this.popup ? 'bookmarklet' : 'quick', key: this.keeper.keyFor(signature) });
    if (!built.ok) {
      this.state.set({ kind: 'invalid', message: built.message });
      return;
    }
    this.state.set({ kind: 'pending' });
    const result = await this.store.submit(built.draft, files);
    if (!result.ok) {
      this.state.set({ kind: 'failed', message: result.message });
      return;
    }
    this.keeper.reset();
    this.state.set({ kind: 'saved', view: result.view });
    if (this.popup) setTimeout(() => this.document.defaultView?.close(), POPUP_CLOSE_DELAY_MS);
  }

  /** "Capture another": a fresh, empty form with a new key. */
  protected another(): void {
    this.link.set('');
    this.title.set('');
    this.text.set('');
    this.remark.set('');
    this.files.set([]);
    this.state.set({ kind: 'idle' });
    afterNextRender(() => this.textField()?.nativeElement.focus(), { injector: this.injector });
  }
}
