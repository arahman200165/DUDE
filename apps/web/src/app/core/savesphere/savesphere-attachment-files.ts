import { DestroyRef, Injectable, InjectionToken, inject, signal } from '@angular/core';
import { downloadFile } from '../../shared/utils/download-file';
import { SaveSphereError } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';

/** What one attachment's bytes are doing on the desktop copy: being read, shown (an object URL), saved, or refused with a fixed sentence. */
export type AttachmentFileState =
  | { readonly status: 'loading'; readonly purpose: 'preview' | 'save' }
  | { readonly status: 'previewing'; readonly url: string }
  | { readonly status: 'saved' }
  | { readonly status: 'failed'; readonly message: string };

/** The browser's Save As for a Blob (`downloadFile`); a test seam. */
export const ATTACHMENT_SAVER = new InjectionToken<(blob: Blob, name: string, mediaType: string) => void>('DUDE-DevTools SaveSphere attachment saver', {
  providedIn: 'root',
  factory: () => (blob, name, mediaType) => downloadFile(blob, name, mediaType),
});

/** Object URLs kept alive at once; the oldest is revoked first so a long session does not pile up megabytes. */
export const PREVIEW_URLS_MAX = 6;

/**
 * Attachment bytes of the desktop copy (Milestone 878, chunk B2; PD-174). The replica serves a file over IPC, not over http, so the page reads it into a Blob and
 * either shows it from an object URL (raster images, audio, video; the same inert types the Hub serves inline, SVG only as an `<img>`) or saves it with the shared
 * `downloadFile` (the browser's Save As, so the owner picks the destination). A file that is not on the device is fetched from the Hub by the Agent within the budget;
 * when that cannot happen the state is `failed` with the fixed "not downloaded, needs the Hub or a larger budget" sentence. Hosts without a replica never use it.
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereAttachmentFiles {
  private readonly facet = inject(SAVESPHERE).replica ?? null;
  private readonly saver = inject(ATTACHMENT_SAVER);
  private readonly statesState = signal<ReadonlyMap<string, AttachmentFileState>>(new Map());
  private readonly urls: string[] = [];

  readonly supported = this.facet !== null;
  readonly states = this.statesState.asReadonly();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      for (const url of this.urls.splice(0)) URL.revokeObjectURL(url);
    });
  }

  stateOf(id: string): AttachmentFileState | undefined {
    return this.statesState().get(id);
  }

  /** Reads the file and shows it (an object URL the preview element uses). A second call for a file already shown does nothing. */
  async preview(id: string): Promise<void> {
    const current = this.stateOf(id);
    if (this.facet === null || current?.status === 'loading' || current?.status === 'previewing') return;
    this.set(id, { status: 'loading', purpose: 'preview' });
    try {
      const file = await this.facet.readAttachment(id);
      const url = URL.createObjectURL(file.blob);
      this.urls.push(url);
      while (this.urls.length > PREVIEW_URLS_MAX) this.dropOldest();
      this.set(id, { status: 'previewing', url });
    } catch (error) {
      this.set(id, { status: 'failed', message: messageOf(error) });
    }
  }

  /** Reads the file and hands it to the browser's Save As under its own name. */
  async save(id: string): Promise<void> {
    const current = this.stateOf(id);
    if (this.facet === null || current?.status === 'loading') return;
    const keep = current?.status === 'previewing' ? current : null;
    this.set(id, { status: 'loading', purpose: 'save' });
    try {
      const file = await this.facet.readAttachment(id);
      this.saver(file.blob, file.name, file.mediaType);
      this.set(id, keep ?? { status: 'saved' });
    } catch (error) {
      this.set(id, { status: 'failed', message: messageOf(error) });
    }
  }

  /** The page could not play or draw the bytes of a preview: the URL is released and the owner is told the file can still be saved. */
  reportBroken(id: string): void {
    const current = this.stateOf(id);
    if (current?.status === 'previewing') this.revoke(current.url);
    this.set(id, { status: 'failed', message: 'The preview could not be shown. The file can still be saved.' });
  }

  /** Clears a finished or failed state (the message goes away, a shown preview is revoked). */
  clear(id: string): void {
    const current = this.stateOf(id);
    if (current === undefined || current.status === 'loading') return;
    if (current.status === 'previewing') this.revoke(current.url);
    this.statesState.update((map) => {
      const next = new Map(map);
      next.delete(id);
      return next;
    });
  }

  private dropOldest(): void {
    const oldest = this.urls.shift();
    if (oldest === undefined) return;
    URL.revokeObjectURL(oldest);
    // The element showing it would now be broken: its state returns to idle so it offers "Show preview" again.
    this.statesState.update((map) => {
      const next = new Map(map);
      for (const [id, state] of map) if (state.status === 'previewing' && state.url === oldest) next.delete(id);
      return next;
    });
  }

  private revoke(url: string): void {
    const at = this.urls.indexOf(url);
    if (at >= 0) this.urls.splice(at, 1);
    URL.revokeObjectURL(url);
  }

  private set(id: string, state: AttachmentFileState): void {
    this.statesState.update((map) => new Map(map).set(id, state));
  }
}

const messageOf = (error: unknown): string => (error instanceof SaveSphereError ? error.message : 'The file could not be read from the local copy.');
