import { Component, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { SaveSphereStore } from '../../../core/savesphere/savesphere.store';
import { canCancelUpload, canDismissUpload, canRetryUpload, describeUpload, uploadPercent, type UploadJob } from '../../../core/savesphere/savesphere-upload';

/**
 * The uploads in flight or just finished (Milestone 872, chunk B): one row per job with its sentence of state, an accessible progress bar while it runs, and
 * Cancel, Resume or Try again, and Dismiss as the state allows. A finished File item job links to the new item. State and rules are the pure
 * `savesphere-upload.ts`; the store owns the transfer. Completion and failure are said once in the page's polite live region (the store notice), so the bar
 * itself never chatters.
 */
@Component({
  selector: 'app-savesphere-upload-list',
  imports: [RouterLink],
  templateUrl: './savesphere-upload-list.html',
})
export class SaveSphereUploadList {
  protected readonly store = inject(SaveSphereStore);
  readonly jobs = input.required<readonly UploadJob[]>();

  protected readonly describe = describeUpload;
  protected readonly percent = uploadPercent;
  protected readonly canCancel = canCancelUpload;
  protected readonly canRetry = canRetryUpload;
  protected readonly canDismiss = canDismissUpload;
}
