import type { WatchCaptureAgentMethod, WatchCaptureAgentMethodMap } from '@dude-devtools/contracts';
import { DeviceStoreError } from '../device-store/agent-host';
import type { DeviceStoreHost } from '../device-store/agent-host';
import { getDeviceStoreHost } from '../device-store/store-client';
import { CapturePortError } from './capture-engine';
import type { CapturePort } from './capture-engine';

/**
 * The Device Agent behind the capture engine (32-SS3, Milestone 910): the journal and the capture queue stay in the Agent (device store migration 0008, the M901 queue), main only calls the
 * main-only `watch.*` methods. A failure becomes a `CapturePortError` with the Agent's closed code (`too-large`, `file-unreadable`, `changed-while-reading`, `queue-full`, `unavailable`...),
 * never a message that could carry a path.
 */
export const WATCH_CAPTURE_TIMEOUT_MS = 10 * 60_000;
const QUICK_TIMEOUT_MS = 30_000;

export function createAgentCapturePort(host: () => DeviceStoreHost | null = getDeviceStoreHost): CapturePort {
  async function call<M extends WatchCaptureAgentMethod>(method: M, params: WatchCaptureAgentMethodMap[M]['params'], timeoutMs = QUICK_TIMEOUT_MS): Promise<WatchCaptureAgentMethodMap[M]['result']> {
    const h = host();
    if (h === null) throw new CapturePortError('unavailable');
    try {
      return await h.call(method, params, { timeoutMs });
    } catch (error) {
      throw new CapturePortError(error instanceof DeviceStoreError ? error.code : 'internal');
    }
  }
  return {
    lookup: (folderId, paths) => call('watch.journal.lookup', { folderId, paths }),
    page: (folderId, after, limit) => call('watch.journal.page', { folderId, after, limit }),
    record: async (folderId, entries) => { await call('watch.journal.record', { folderId, entries }); },
    forget: async (folderId, path) => (await call('watch.journal.forget', { folderId, ...(path === undefined ? {} : { path }) })).removed,
    counts: (folderId) => call('watch.journal.counts', { folderId }),
    capture: (params) => call('watch.capture', params, WATCH_CAPTURE_TIMEOUT_MS),
  };
}
