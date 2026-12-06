import type { JobHandle } from '../jobs/job-status.js';
import type { MarkExpiredResult, PurgeService } from './purge-service.js';

/** The `savesphere-trash-mark` job runs once a day (PD-167). */
export const TRASH_MARK_INTERVAL_MS = 24 * 3600_000;
/** The first run waits this long after start so it never competes with the start-up catch-up and the sweeps. */
export const TRASH_MARK_INITIAL_DELAY_MS = 6 * 60_000;

export function trashMarkSummary(result: MarkExpiredResult): string {
  return result.marked === 0 ? 'No trashed item was past 30 days.' : `Marked ${result.marked} trashed item${result.marked === 1 ? '' : 's'} as ready to delete. Nothing was deleted.`;
}

/**
 * Runs `PurgeService.markExpired` daily (the first run after `initialDelayMs`) and reports each run to the job registry. The job ONLY marks (PD-167): there is
 * no code path from this timer to a deletion; the owner's previewed, step-up purge is the only thing that removes an item. A failing run is rethrown by
 * `track` after it is recorded and caught here, so the timer survives. Returns the stop function.
 */
export function startTrashMarking(service: Pick<PurgeService, 'markExpired'>, options: { intervalMs?: number; initialDelayMs?: number; job?: JobHandle; onError?: (error: unknown) => void } = {}): () => void {
  const run = (): void => {
    try {
      const mark = (): MarkExpiredResult => service.markExpired();
      if (options.job) options.job.track(mark, (result) => ({ outcome: 'success', summary: trashMarkSummary(result) }));
      else mark();
    } catch (error) {
      options.onError?.(error);
    }
  };
  let interval: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    run();
    interval = setInterval(run, options.intervalMs ?? TRASH_MARK_INTERVAL_MS);
    interval.unref();
  }, options.initialDelayMs ?? TRASH_MARK_INITIAL_DELAY_MS);
  first.unref();
  return () => { clearTimeout(first); if (interval !== undefined) clearInterval(interval); };
}
