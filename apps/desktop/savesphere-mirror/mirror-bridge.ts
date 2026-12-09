import { BrowserWindow, app, ipcMain } from 'electron';
import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { DesktopMirrorStatus } from '@dude/contracts/shared/models/platform-bridge.model';
import { isTrustedSender } from '../ipc-sender';
import { isRootGranted } from '../fs-grants';
import { trashToRecycleBin } from '../fs-mutation';
import { createAgentMirrorAttachments, createAgentMirrorJournal, createAgentMirrorLibrary, createMirrorGrantStore } from './agent-mirror-port';
import { createMirrorEngine } from './mirror-engine';
import { createNodeMirrorFs } from './mirror-fs';
import { MirrorServiceError, MIRROR_SERVICE_MESSAGES, createMirrorService } from './mirror-service';
import type { MirrorService } from './mirror-service';
import { parseConfirmParams, parseInitialSyncParams, parsePreviewParams, parsePushPayload, parseRevokeParams } from './mirror-validation';

/**
 * `window.dude.savesphereMirror` (32-SS3, Milestone 919 part B; PD-195): the Markdown mirror's IPC surface. Every channel is sender-checked (`isTrustedSender`: only the app window's top frame), takes
 * exactly the arguments listed here and validates them strictly (`mirror-validation.ts`) before anything runs. Results are `{ ok, result | error: { code, message } }` with closed codes and fixed
 * sentences: no path, no content and no stack ever crosses. `preview` and `confirm` are the two steps of the standing grant (the token is bound to the calling window and expires in 60 seconds).
 */
export const MIRROR_CHANNELS = {
  status: 'dude:savesphereMirror:status',
  preview: 'dude:savesphereMirror:preview',
  confirm: 'dude:savesphereMirror:confirm',
  revoke: 'dude:savesphereMirror:revoke',
  pushItem: 'dude:savesphereMirror:pushItem',
  initialSync: 'dude:savesphereMirror:initialSync',
  statusChanged: 'dude:savesphereMirror:statusChanged',
} as const;

type Envelope<T> = { readonly ok: true; readonly result: T } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };
const FORBIDDEN: Envelope<never> = { ok: false, error: { code: 'forbidden', message: MIRROR_SERVICE_MESSAGES.forbidden } };
const BAD: Envelope<never> = { ok: false, error: { code: 'bad-request', message: MIRROR_SERVICE_MESSAGES['bad-request'] } };

export async function mirrorEnvelope<T>(work: () => Promise<T>): Promise<Envelope<T>> {
  try {
    return { ok: true, result: await work() };
  } catch (error) {
    if (error instanceof MirrorServiceError) return { ok: false, error: { code: error.code, message: error.message } };
    return { ok: false, error: { code: 'unavailable', message: MIRROR_SERVICE_MESSAGES.unavailable } };
  }
}

/** The handlers over a service (exported so the bridge spec can drive them without Electron). `ownerId` is the calling window's `webContents.id`. */
export function createMirrorHandlers(service: MirrorService) {
  return {
    status: (args: readonly unknown[]): Promise<Envelope<DesktopMirrorStatus>> => (args.length === 0 ? mirrorEnvelope(() => service.status()) : Promise.resolve(BAD)),
    preview: (ownerId: number, args: readonly unknown[]) => { const p = args.length === 1 ? parsePreviewParams(args[0]) : null; return p === null ? Promise.resolve(BAD) : mirrorEnvelope(() => service.preview(ownerId, p)); },
    confirm: (ownerId: number, args: readonly unknown[]) => { const p = args.length === 1 ? parseConfirmParams(args[0]) : null; return p === null ? Promise.resolve(BAD) : mirrorEnvelope(() => service.confirm(ownerId, p.token)); },
    revoke: (args: readonly unknown[]) => { const p = args.length === 1 ? parseRevokeParams(args[0]) : null; return p === null ? Promise.resolve(BAD) : mirrorEnvelope(() => service.revoke(p.grantId)); },
    pushItem: (args: readonly unknown[]) => { const p = args.length === 1 ? parsePushPayload(args[0]) : null; return p === null ? Promise.resolve(BAD) : mirrorEnvelope(() => service.push(p)); },
    initialSync: (args: readonly unknown[]) => { const p = args.length === 1 ? parseInitialSyncParams(args[0]) : null; return p === null ? Promise.resolve(BAD) : mirrorEnvelope(() => service.initialSync(p)); },
  };
}

const sanitizeLabel = (value: string): string => value.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'device';

export function registerMirrorHandlers(window: BrowserWindow): void {
  const journal = createAgentMirrorJournal();
  const fs = createNodeMirrorFs();
  const engine = createMirrorEngine({
    fs, journal, trash: { moveToRecycleBin: trashToRecycleBin }, attachments: createAgentMirrorAttachments(),
    sha256Hex: (bytes) => createHash('sha256').update(bytes).digest('hex'), now: () => Date.now(), deviceLabel: sanitizeLabel(hostname()),
  });
  const service = createMirrorService({
    engine, journal, library: createAgentMirrorLibrary(), grants: createMirrorGrantStore(), fs,
    isRootGranted: (path) => isRootGranted(path),
    forbiddenRoots: () => [app.getPath('userData'), join(app.getPath('appData'), 'DUDE')],
    onChange: () => {
      if (window.isDestroyed() || window.webContents.isDestroyed()) return;
      void service.status().then((status) => { if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(MIRROR_CHANNELS.statusChanged, status); }).catch(() => undefined);
    },
  });
  const handlers = createMirrorHandlers(service);
  ipcMain.handle(MIRROR_CHANNELS.status, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.status(args) : Promise.resolve(FORBIDDEN)));
  ipcMain.handle(MIRROR_CHANNELS.preview, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.preview(event.sender.id, args) : Promise.resolve(FORBIDDEN)));
  ipcMain.handle(MIRROR_CHANNELS.confirm, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.confirm(event.sender.id, args) : Promise.resolve(FORBIDDEN)));
  ipcMain.handle(MIRROR_CHANNELS.revoke, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.revoke(args) : Promise.resolve(FORBIDDEN)));
  ipcMain.handle(MIRROR_CHANNELS.pushItem, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.pushItem(args) : Promise.resolve(FORBIDDEN)));
  ipcMain.handle(MIRROR_CHANNELS.initialSync, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.initialSync(args) : Promise.resolve(FORBIDDEN)));
}
