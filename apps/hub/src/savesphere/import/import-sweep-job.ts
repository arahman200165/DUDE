import type { JobHandle } from '../../jobs/job-status.js';
import type { ImportRunService } from './import-run-service.js';

/** The `savesphere-import-staging-sweep` job runs hourly (32-SS3, Milestone 912, PD-199). */
export const IMPORT_SWEEP_INTERVAL_MS = 3600_000;
/** The first run waits this long after start so it never competes with the start-up catch-up. */
export const IMPORT_SWEEP_INITIAL_DELAY_MS = 4 * 60_000;

export function importSweepSummary(result: { failed: number; dropped: number; removedDirs: number }): string {
  const parts: string[] = [];
  if (result.failed > 0) parts.push(`expired ${result.failed} import${result.failed === 1 ? '' : 's'} that stopped moving`);
  if (result.dropped > 0) parts.push(`dropped the staging of ${result.dropped} finished import${result.dropped === 1 ? '' : 's'}`);
  if (result.removedDirs > 0) parts.push(`removed ${result.removedDirs} old work folder${result.removedDirs === 1 ? '' : 's'}`);
  return parts.length === 0 ? 'No import staging to clean up.' : `${parts.join(', ')}.`.replace(/^./, (c) => c.toUpperCase());
}

/**
 * Runs `ImportRunService.sweep` hourly (the first run after `initialDelayMs`) and reports each run to the job registry. The sweep removes only STAGING (the parsed rows, their staged blob
 * references and abandoned work directories) and fails runs the owner never finished; it deletes no library content. A failing run is rethrown by `track` after it is recorded and caught here,
 * so the timer survives. Returns the stop function.
 */
export function startImportSweep(service: Pick<ImportRunService, 'sweep'>, options: { intervalMs?: number; initialDelayMs?: number; job?: JobHandle; onError?: (error: unknown) => void } = {}): () => void {
  const run = (): void => {
    const work = async (): Promise<void> => {
      try {
        if (options.job) await options.job.track(() => service.sweep(), (result) => ({ outcome: 'success', summary: importSweepSummary(result) }));
        else await service.sweep();
      } catch (error) {
        options.onError?.(error);
      }
    };
    void work();
  };
  let interval: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    run();
    interval = setInterval(run, options.intervalMs ?? IMPORT_SWEEP_INTERVAL_MS);
    interval.unref();
  }, options.initialDelayMs ?? IMPORT_SWEEP_INITIAL_DELAY_MS);
  first.unref();
  return () => { clearTimeout(first); if (interval !== undefined) clearInterval(interval); };
}
