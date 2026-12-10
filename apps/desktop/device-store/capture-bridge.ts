import { ipcMain } from 'electron';
import type { BrowserWindow } from 'electron';
import { CAPTURE_AGENT_METHODS, CAPTURE_CHANGED_CHANNEL, CAPTURE_METHODS } from '@dude-devtools/contracts';
import type { CaptureAgentMethod, CaptureAgentMethodMap } from '@dude-devtools/contracts';
import type { DesktopHubResult } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { DeviceStoreError } from './agent-host';
import type { DeviceStoreHost } from './agent-host';
import { getDeviceStoreHost } from './store-client';

/**
 * The desktop capture queue for the DUDE-DevTools window (32-SS3, Milestone 901, PD-184, PD-188): one `dude:savesphere:capture:<method>` channel per `DesktopCaptureBridge` method, generated
 * from the single `CAPTURE_METHODS` table in `@dude-devtools/contracts`, plus the push `dude:savesphere:capture:changed`. The Device Agent owns the queue, the staged files and the drain to
 * the Hub; main only forwards.
 *
 * Main is the trust boundary, the same as for the replica bridge: every call is accepted only from this window's own `webContents`, takes exactly the arity the table says, is
 * parsed by the same closed grammar the Agent applies again (a channel of `quick` or `drop` only, bounded text and remark, an http(s) link, at most 20 absolute local paths) and only
 * then reaches the Agent. The renderer never supplies a path itself: the preload resolves `File` objects with `webUtils.getPathForFile` (a `File` cannot be forged), and the Agent
 * refuses anything that is not a regular file when it stages the copy. There is no channel that returns a staged path, a token or the Hub address. Failures become
 * `{ ok: false, error: { code, message } }`, never a stack; content is passed through verbatim and never logged.
 */

const FORBIDDEN = 'forbidden';
const fail = (code: string, message: string): DesktopHubResult<never> => ({ ok: false, error: { code, message } });

/** Staging a large file is part of the acknowledgement, so `submit` may take a while on a big drop; everything else is a quick read or write. */
const TIMEOUT_MS: Partial<Record<CaptureAgentMethod, number>> = {
  'capture.submit': 10 * 60_000,
  'capture.discard': 30_000,
};

export function registerCaptureHandlers(window: BrowserWindow, host: () => DeviceStoreHost | null = getDeviceStoreHost): void {
  const own = (sender: unknown): boolean => sender === window.webContents;

  const define = <M extends CaptureAgentMethod>(method: M): void => {
    const definition = CAPTURE_METHODS[method];
    ipcMain.handle(definition.channel, async (event, ...args: unknown[]): Promise<DesktopHubResult<CaptureAgentMethodMap[M]['result']>> => {
      if (!own(event.sender)) return fail(FORBIDDEN, FORBIDDEN);
      if (args.length !== definition.arity) return fail('bad-request', 'Invalid request.');
      const parsed = (definition.parse as (value: unknown) => { ok: true; params: CaptureAgentMethodMap[M]['params'] } | { ok: false; message: string })(definition.arity === 0 ? {} : args[0]);
      if (!parsed.ok) return fail('bad-request', parsed.message);
      const h = host();
      if (!h) return fail('unavailable', 'The device agent is not running.');
      try {
        return { ok: true, result: await h.call(method, parsed.params, { timeoutMs: TIMEOUT_MS[method] }) };
      } catch (error) {
        if (error instanceof DeviceStoreError) return fail(error.code, error.message);
        return fail('internal', 'The capture request failed.');
      }
    });
  };
  for (const method of CAPTURE_AGENT_METHODS) define(method);

  // Push: the Agent reports every change of the queue's counts, blocked reason or schedule (counts only; the renderer refetches the list).
  host()?.onEvent?.((frame) => {
    if (frame.event !== 'capture.changed') return;
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    window.webContents.send(CAPTURE_CHANGED_CHANNEL, frame.status);
  });
}
