import { BrowserWindow } from 'electron';
import type { IpcMainInvokeEvent, WebContents } from 'electron';

/**
 * Only a real app window's top frame may call a privileged handler: the sender must be a live `webContents` that belongs to a `BrowserWindow`, and the calling frame (when Electron says
 * which) must be that window's main frame, never an embedded or sandboxed child frame. Shared by `sys-bundle.ts` and the watched-folder handlers (Milestone 910).
 */
export function isTrustedSender(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): boolean {
  const sender: WebContents | undefined = event.sender;
  if (!sender || sender.isDestroyed()) return false;
  if (!BrowserWindow.fromWebContents(sender)) return false;
  return !event.senderFrame || event.senderFrame === sender.mainFrame;
}
