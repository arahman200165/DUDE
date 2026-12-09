import { ipcMain } from 'electron';
import { tmpdir } from 'node:os';
import { isTrustedSender } from '../ipc-sender';
import { isRootGranted } from '../fs-grants';
import { DeviceStoreError } from '../device-store/agent-host';
import { getDeviceStoreHost } from '../device-store/store-client';
import { createNodeCaptureFs } from '../watch-capture/capture-fs';
import { FolderImportError, createFolderImport } from './folder-import';
import type { FolderImportAgent, FolderImportPreview, FolderImportStarted } from './folder-import';

/**
 * `window.dude.saveSphereImport` (32-SS3, Milestone 913; PD-197): import a folder into SaveSphere. Two channels, both sender-checked (`isTrustedSender`: only the app window's top frame), both with strict
 * argument validation before anything runs. `previewFolder` takes the `rootPath` the native folder picker (`dude:fs:pickDirectory`, Phase 29) returned and granted for this session, counts the files and sends
 * nothing; `startFolder` takes the single-use token of that review, zips the folder READ-ONLY into a temporary archive and has the Device Agent upload it with the owner session and stage a
 * `folder-markdown` run. The renderer never supplies a path to the Agent and never sees a Hub credential. Results are `{ ok, result | error: { code, message } }` with closed codes and fixed sentences.
 */
export const FOLDER_IMPORT_CHANNELS = { preview: 'dude:saveSphereImport:previewFolder', start: 'dude:saveSphereImport:startFolder' } as const;

type Envelope<T> = { readonly ok: true; readonly result: T } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };
const FORBIDDEN: Envelope<never> = { ok: false, error: { code: 'forbidden', message: 'Not allowed.' } };

/** The Agent behind the upload, through the Device State Store host. A closed code is all that survives a failure. */
export function createAgentFolderImport(host: () => ReturnType<typeof getDeviceStoreHost> = getDeviceStoreHost): FolderImportAgent {
  return {
    async stage(params) {
      const h = host();
      if (h === null) throw new DeviceStoreError('unavailable', 'unavailable');
      return h.call('hub.owner.stageImportFile', params, { timeoutMs: 6 * 60 * 60_000 });
    },
  };
}

async function wrap<T>(work: () => Promise<T>): Promise<Envelope<T>> {
  try {
    return { ok: true, result: await work() };
  } catch (error) {
    if (error instanceof FolderImportError) return { ok: false, error: { code: error.code, message: error.message } };
    return { ok: false, error: { code: 'unavailable', message: 'Folder import is not available.' } };
  }
}

export function registerFolderImportHandlers(): void {
  const service = createFolderImport({ fs: createNodeCaptureFs(), agent: createAgentFolderImport(), isGranted: isRootGranted, tmpDir: tmpdir() });
  ipcMain.handle(FOLDER_IMPORT_CHANNELS.preview, (event, ...args: unknown[]): Promise<Envelope<FolderImportPreview>> =>
    (isTrustedSender(event) ? wrap(() => (args.length === 1 ? service.preview(event.sender.id, args[0]) : Promise.reject(new FolderImportError('bad-request')))) : Promise.resolve(FORBIDDEN)));
  ipcMain.handle(FOLDER_IMPORT_CHANNELS.start, (event, ...args: unknown[]): Promise<Envelope<FolderImportStarted>> =>
    (isTrustedSender(event) ? wrap(() => (args.length === 1 ? service.start(event.sender.id, args[0]) : Promise.reject(new FolderImportError('bad-request')))) : Promise.resolve(FORBIDDEN)));
}
