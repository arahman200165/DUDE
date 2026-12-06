import type { JobHandle } from '../jobs/job-status.js';
import type { HistoryService, ThinResult } from './history-service.js';

/** The `savesphere-history-thin` job runs once a day (PD-165). */
export const HISTORY_THIN_INTERVAL_MS = 24 * 3600_000;
/** The first run waits this long after start so it never competes with the start-up catch-up and the sweeps. */
export const HISTORY_THIN_INITIAL_DELAY_MS = 5 * 60_000;

export function historyThinSummary(result: ThinResult): string {
  const removed = result.snapshots + result.revisions;
  if (removed === 0) return result.items === 0 ? 'No note history was past the keep-all period.' : `Checked ${result.items} item${result.items === 1 ? '' : 's'}; nothing needed thinning.`;
  return `Thinned ${removed} old version${removed === 1 ? '' : 's'} across ${result.items} item${result.items === 1 ? '' : 's'}.`;
}

/**
 * Runs `HistoryService.thin` daily (the first run after `initialDelayMs`) and reports each run to the job registry. A failing run is rethrown by `track`
 * after it is recorded and caught here, so the timer survives; the next run starts from scratch (thinning is idempotent). Returns the stop function.
 */
export function startHistoryThinning(service: Pick<HistoryService, 'thin'>, options: { intervalMs?: number; initialDelayMs?: number; job?: JobHandle; onError?: (error: unknown) => void } = {}): () => void {
  const run = (): void => {
    try {
      const thin = (): ThinResult => service.thin();
      if (options.job) options.job.track(thin, (result) => ({ outcome: 'success', summary: historyThinSummary(result) }));
      else thin();
    } catch (error) {
      options.onError?.(error);
    }
  };
  let interval: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    run();
    interval = setInterval(run, options.intervalMs ?? HISTORY_THIN_INTERVAL_MS);
    interval.unref();
  }, options.initialDelayMs ?? HISTORY_THIN_INITIAL_DELAY_MS);
  first.unref();
  return () => { clearTimeout(first); if (interval !== undefined) clearInterval(interval); };
}
