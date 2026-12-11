import { uploadFileResumable, type HubClient } from '@dude-devtools/api-client';
import { MobileHubError } from '../../hub/types';
import { fileRangeSha256, fileRangeSource } from '../../hub/native';
import type { SaveSphereRuntime } from '../runtime';
import { discardPickedCopy, pickNoteFile, readFileHead } from './pickers';
import type { NoteAttachDeps } from './model';

/**
 * The production wiring of "Add image" and "Add file" (32-SS4, Milestone 972): the SAME streaming upload the capture queue uses (`uploadFileResumable` over a native file range, with the device
 * token and `authRetryOn403: false` so a 403 is a refusal, never mistaken for an expired token), then the attachment is adopted on the open note with `saveSphereReplicaAddAttachment`, the
 * device-credential replica route (`POST /replica/items/:id/attachments`: a confirmed replica, an upload made by this same device, the owner route's service and rules). The owner route
 * `saveSphereAddAttachment` refuses a device token (403), so it is never used here.
 */
export function createNoteAttachDeps(runtime: SaveSphereRuntime): NoteAttachDeps {
  const caller = <T>(fn: (api: HubClient, token: string) => Promise<T>, options?: { authRetryOn403?: boolean }): Promise<T> => {
    const hub = runtime.captureHub();
    if (hub === null) return Promise.reject(new MobileHubError('not-enrolled', 'This device is not connected to a Hub.'));
    return hub.caller.withToken(fn, options);
  };
  return {
    pick: pickNoteFile,
    readHead: readFileHead,
    discardCopy: discardPickedCopy,
    upload: file => caller(async (api, token) => {
      const blob = await uploadFileResumable(api, fileRangeSource(file.uri, file.size), { auth: token, name: file.name, mime: file.mime, sha256Hex: fileRangeSha256 });
      return { uploadId: blob.uploadId };
    }, { authRetryOn403: false }),
    addAttachment: (itemId, body) => caller(async (api, token) => {
      const attachment = await api.saveSphereReplicaAddAttachment(token, itemId, body);
      return { sha256: attachment.sha256, name: attachment.name };
    }, { authRetryOn403: false }),
  };
}
