import { BrowserWindow, app, ipcMain, shell } from 'electron';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { DesktopEditorStatus } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { isTrustedSender } from '../ipc-sender';
import { createEditorEngine, EditorSessionError } from './editor-engine';
import type { EditorEngine, EditorErrorCode } from './editor-engine';
import { createNodeEditorFs } from './editor-fs';
import { parseOpenPayload, parseSaveResult, parseStopParams } from './editor-validation';

/**
 * `window.dude.savesphereEditor` (32-SS3, Milestone 921; PD-196): the external-editor round-trip's IPC surface. Every channel is sender-checked (`isTrustedSender`: only the app window's top frame), takes
 * exactly the arguments listed here and validates them strictly (`editor-validation.ts`) before anything runs. NOTHING the renderer sends can name a path: a session is opened from a note payload
 * (item id and content), the folder and the file name are made here, and the renderer refers to a session only by its item id. Results are `{ ok, result | error: { code, message } }` with closed codes
 * and fixed sentences: no path, no content and no stack ever crosses.
 *
 * Why this is not a standing grant and needs no confirmation step (Destructive-Action Contract): the copy lives in a DUDE-DevTools-owned temporary folder (`<temp>/DUDE/savesphere-editor-sessions`), never inside a
 * folder the user granted or picked; opening it hands the user's own text to the application they chose; nothing of the user's is overwritten or deleted (a conflict writes a copy beside the file) and the
 * only delete removes the files main itself created in its own session folder, checked by path containment and the session marker (`editor-fs.ts`). The note is changed only through the renderer's own
 * merge, as a recoverable version.
 */
export const EDITOR_CHANNELS = {
  open: 'dude:savesphereEditor:open',
  stop: 'dude:savesphereEditor:stop',
  status: 'dude:savesphereEditor:status',
  takeSaves: 'dude:savesphereEditor:takeSaves',
  resolveSave: 'dude:savesphereEditor:resolveSave',
  statusChanged: 'dude:savesphereEditor:statusChanged',
  savesReady: 'dude:savesphereEditor:savesReady',
} as const;

export const EDITOR_MESSAGES: Readonly<Record<EditorErrorCode | 'forbidden', string>> = {
  'bad-request': 'That request was not valid.',
  forbidden: 'Not allowed.',
  unavailable: 'The external editor is not available right now.',
  'not-found': 'That note has no editing session.',
  'too-large': 'This note is too large to edit in another app.',
  limit: 'Too many notes are open in other apps. Stop editing one first.',
  'open-failed': 'No app could open the Markdown copy. Choose a default app for .md files and try again.',
  trashed: 'This note is in the trash.',
};

type Envelope<T> = { readonly ok: true; readonly result: T } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };
const fail = (code: EditorErrorCode | 'forbidden'): Envelope<never> => ({ ok: false, error: { code, message: EDITOR_MESSAGES[code] } });
const FORBIDDEN = fail('forbidden');
const BAD = fail('bad-request');

export async function editorEnvelope<T>(work: () => Promise<T>): Promise<Envelope<T>> {
  try {
    return { ok: true, result: await work() };
  } catch (error) {
    return error instanceof EditorSessionError ? fail(error.code) : fail('unavailable');
  }
}

/** The handlers over an engine (exported so the bridge spec can drive them without Electron). */
export function createEditorHandlers(engine: Pick<EditorEngine, 'open' | 'stop' | 'status' | 'takeSaves' | 'resolveSave'>) {
  return {
    open: (args: readonly unknown[]) => { const p = args.length === 1 ? parseOpenPayload(args[0]) : null; return p === null ? Promise.resolve(BAD) : editorEnvelope(() => engine.open(p)); },
    stop: (args: readonly unknown[]) => { const p = args.length === 1 ? parseStopParams(args[0]) : null; return p === null ? Promise.resolve(BAD) : editorEnvelope(() => engine.stop(p.itemId, { discard: p.discard })); },
    status: (args: readonly unknown[]): Promise<Envelope<DesktopEditorStatus>> => (args.length === 0 ? editorEnvelope(async () => engine.status()) : Promise.resolve(BAD)),
    takeSaves: (args: readonly unknown[]) => (args.length === 0 ? editorEnvelope(async () => engine.takeSaves()) : Promise.resolve(BAD)),
    resolveSave: (args: readonly unknown[]) => { const p = args.length === 1 ? parseSaveResult(args[0]) : null; return p === null ? Promise.resolve(BAD) : editorEnvelope(async () => { await engine.resolveSave(p); return { ok: true as const }; }); },
  };
}

const sanitizeLabel = (value: string): string => value.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'device';
/** The only folder sessions live in: DUDE-DevTools-owned, in the OS temp area (not the roaming profile and not a folder the user granted). */
export const editorSessionsRoot = (): string => join(app.getPath('temp'), 'DUDE-DevTools', 'savesphere-editor-sessions');
const QUIT_WAIT_MS = 3_000;

export function registerEditorHandlers(window: BrowserWindow): void {
  const fs = createNodeEditorFs(editorSessionsRoot());
  const send = (channel: string, payload?: unknown): void => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    if (payload === undefined) window.webContents.send(channel); else window.webContents.send(channel, payload);
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const engine = createEditorEngine({
    fs,
    opener: (sid, name) => shell.openPath(fs.absolute(sid, name)),
    sha256Hex: (bytes) => createHash('sha256').update(bytes).digest('hex'),
    now: () => Date.now(),
    newSessionId: () => randomBytes(8).toString('hex'),
    newEventId: () => randomUUID(),
    deviceLabel: sanitizeLabel(hostname()),
    onChange: () => {
      if (timer !== null) return;
      timer = setTimeout(() => { timer = null; send(EDITOR_CHANNELS.statusChanged, engine.status()); }, 150);
    },
    onSavesReady: () => send(EDITOR_CHANNELS.savesReady),
  });
  // a crash can leave a folder behind: the ones with our marker and older than a day go at the next start
  void engine.sweepStale().catch(() => undefined);
  let quitting = false;
  app.on('before-quit', (event) => {
    if (quitting || engine.count() === 0) return;
    quitting = true;
    event.preventDefault();
    void Promise.race([engine.shutdown(), new Promise((resolve) => setTimeout(resolve, QUIT_WAIT_MS))]).catch(() => undefined).finally(() => app.quit());
  });
  const handlers = createEditorHandlers(engine);
  ipcMain.handle(EDITOR_CHANNELS.open, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.open(args) : Promise.resolve(FORBIDDEN)));
  ipcMain.handle(EDITOR_CHANNELS.stop, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.stop(args) : Promise.resolve(FORBIDDEN)));
  ipcMain.handle(EDITOR_CHANNELS.status, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.status(args) : Promise.resolve(FORBIDDEN)));
  ipcMain.handle(EDITOR_CHANNELS.takeSaves, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.takeSaves(args) : Promise.resolve(FORBIDDEN)));
  ipcMain.handle(EDITOR_CHANNELS.resolveSave, (event, ...args: unknown[]) => (isTrustedSender(event) ? handlers.resolveSave(args) : Promise.resolve(FORBIDDEN)));
}
