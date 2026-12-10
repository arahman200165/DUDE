import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { QUICK_CAPTURE_CHANNELS as C, QUICK_CAPTURE_GRANTS_MAX } from './quick-capture-contract';
import type { QuickCaptureApi, QuickCaptureAttachResult, QuickCaptureResult, QuickCaptureShown } from './quick-capture-contract';
import type { CaptureStatus } from '@dude-devtools/contracts';

/**
 * The quick-capture window's preload (32-SS3, Milestone 901, PD-188): the ONLY thing the capture page can call, exposed as `window.quickCapture` (`QuickCaptureApi`). It is a separate preload
 * from the main window's, so the page never sees the app's bridge. Nothing here hands the page `ipcRenderer`, a path, a credential or a way to name a file: a dropped `File` is turned into
 * a path HERE (`webUtils.getPathForFile`, which only answers for a real file the user dropped) and main answers with opaque grant ids. Main re-validates every argument.
 */

const noFiles = (skipped: number): QuickCaptureResult<QuickCaptureAttachResult> => ({ ok: true, result: { attachments: [], skipped } });

const api: QuickCaptureApi = {
  ready: () => ipcRenderer.send(C.ready),
  submit: (request) => ipcRenderer.invoke(C.submit, request),
  attachDropped: (files) => {
    const paths: string[] = [];
    let skipped = 0;
    for (const file of files.slice(0, QUICK_CAPTURE_GRANTS_MAX)) {
      try {
        const path = webUtils.getPathForFile(file as File);
        if (path) paths.push(path); else skipped += 1;
      } catch { skipped += 1; }
    }
    skipped += Math.max(0, files.length - QUICK_CAPTURE_GRANTS_MAX);
    if (paths.length === 0) return Promise.resolve(noFiles(skipped));
    return (ipcRenderer.invoke(C.attach, paths) as Promise<QuickCaptureResult<QuickCaptureAttachResult>>).then((result) => (result.ok ? { ok: true, result: { ...result.result, skipped: result.result.skipped + skipped } } : result));
  },
  pickFiles: () => ipcRenderer.invoke(C.pick),
  release: (grantId) => ipcRenderer.invoke(C.release, grantId),
  hide: () => ipcRenderer.invoke(C.hide),
  status: () => ipcRenderer.invoke(C.status),
  recent: () => ipcRenderer.invoke(C.recent),
  retry: (key) => ipcRenderer.invoke(C.retry, key),
  openInbox: () => ipcRenderer.invoke(C.openInbox),
  onShown: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, shown: QuickCaptureShown): void => callback(shown);
    ipcRenderer.on(C.shown, listener);
    return () => ipcRenderer.removeListener(C.shown, listener);
  },
  onStatusChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, status: CaptureStatus): void => callback(status);
    ipcRenderer.on(C.statusChanged, listener);
    return () => ipcRenderer.removeListener(C.statusChanged, listener);
  },
};

contextBridge.exposeInMainWorld('quickCapture', api);
