import { Component, input, signal } from '@angular/core';
import type { AttachmentRowModel } from '../../../core/savesphere/savesphere-attachments';

/**
 * Shows an attachment in place when the serving policy allows it (Milestone 872, chunk B; `saveSphereBlobServing`): raster images in an `<img>`, audio and
 * video in their native controls (same-origin, the owner's cookie authenticates, `?disposition=inline`), plain text as a link that opens in a tab, and an SVG
 * only as an `<img>` (it is inert there and always a download everywhere else). HTML, PDF and every other type are download-only, so nothing is drawn. A trashed
 * file is not loaded. Nothing the file contains is ever parsed by the page.
 */
@Component({
  selector: 'app-savesphere-file-preview',
  templateUrl: './savesphere-file-preview.html',
})
export class SaveSphereFilePreview {
  readonly row = input.required<AttachmentRowModel>();
  readonly large = input(false);
  protected readonly failed = signal(false);
}
