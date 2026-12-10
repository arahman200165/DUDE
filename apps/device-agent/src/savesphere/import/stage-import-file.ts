import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { uploadFileResumable } from '@dude-devtools/api-client';
import type { HubClient, UploadSource } from '@dude-devtools/api-client';
import { SAVESPHERE_IMPORT_KIND_PATTERN } from '@dude-devtools/contracts/hub';
import type { SaveSphereImportRun } from '@dude-devtools/contracts/hub';

/**
 * Folder import, the Agent half (32-SS3, Milestone 913; PD-197): the main process zipped a folder it was allowed to read into a temporary `.zip`; this uploads that ONE file through the resumable upload
 * with the owner bearer and stages an import run for it. The file is only READ. The caller (`hub.owner.stageImportFile`) is main-only: the renderer has no channel to it and never names the path. Nothing
 * about the archive is logged, and a failure keeps a closed code (`invalid-params`, `file-unreadable`) so no path or name travels in an error.
 */
export const STAGE_IMPORT_MAX_BYTES = 8 * 1024 ** 3;

export class StageImportError extends Error {
  constructor(readonly code: 'invalid-params' | 'file-unreadable', message: string) { super(message); this.name = 'StageImportError'; }
}

export interface StageImportParams { readonly path: string; readonly fileName: string; readonly sourceKind: string }

export function checkStageParams(params: StageImportParams): void {
  if (!isAbsolute(params.path) || !params.path.toLowerCase().endsWith('.zip')) throw new StageImportError('invalid-params', 'The archive must be an absolute path to a .zip file.');
  if (!new RegExp(SAVESPHERE_IMPORT_KIND_PATTERN).test(params.sourceKind)) throw new StageImportError('invalid-params', 'The source kind is not valid.');
  if (params.fileName.length < 1 || params.fileName.length > 255) throw new StageImportError('invalid-params', 'The file name must be 1 to 255 characters.');
}

const sha256Hex = async (bytes: Uint8Array): Promise<string> => createHash('sha256').update(bytes).digest('hex');

/** Uploads the file and stages the run. `api` and `token` come from the owner session (`withOwner`). */
export async function stageImportFile(api: HubClient, token: string, params: StageImportParams): Promise<SaveSphereImportRun> {
  checkStageParams(params);
  let size: number;
  try {
    const info = await stat(params.path);
    if (!info.isFile() || info.size <= 0 || info.size > STAGE_IMPORT_MAX_BYTES) throw new StageImportError('file-unreadable', 'The archive is missing, empty or too large.');
    size = info.size;
  } catch (error) {
    throw error instanceof StageImportError ? error : new StageImportError('file-unreadable', 'The archive could not be read.');
  }
  const handle = await open(params.path, 'r').catch(() => { throw new StageImportError('file-unreadable', 'The archive could not be read.'); });
  try {
    const source: UploadSource = {
      size,
      async read(offset, length) {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        if (bytesRead !== length) throw new StageImportError('file-unreadable', 'The archive is shorter than expected.');
        return buffer;
      },
    };
    const uploaded = await uploadFileResumable(api, source, { auth: token, name: basename(params.path), mime: 'application/zip', sha256Hex });
    return await api.saveSphereImportStage(token, { uploadId: uploaded.uploadId, sourceKind: params.sourceKind, fileName: params.fileName });
  } finally {
    await handle.close().catch(() => undefined);
  }
}
