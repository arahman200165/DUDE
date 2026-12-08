import type { DrainOptions, DrainResult } from './runner';

/**
 * The ONE seam through which the capture screen starts an upload from the foreground (32-SS3, Milestone 902 part C, PD-186). PD-186 makes the Kotlin WorkManager job (Milestone 903) the one
 * uploader for the capture directory and `CaptureQueueRunner` the foreground drain until then and a fallback after it: two uploaders on one directory would race and create duplicate
 * upload sessions, so the screen never constructs or calls a runner itself, it calls [ForegroundDrain.start], and Milestone 903 decides here (`allowed`) when the foreground path may
 * run. Pure over its injected runner, so a node spec covers the exclusivity rule.
 */
export interface DrainRunner {
  drain(options?: DrainOptions): Promise<DrainResult>;
  abort(): void;
}

export interface ForegroundDrainDeps {
  readonly runner: DrainRunner;
  /** False while another uploader owns the directory (Milestone 903: the WorkManager job is scheduled and the fallback condition does not hold). Default: always allowed. */
  readonly allowed?: () => boolean;
}

export interface ForegroundDrain {
  /** Runs a pass and answers it, or null when the foreground path is not allowed (nothing was started) or the pass could not run at all. Calls during a pass join it. */
  start(options?: DrainOptions): Promise<DrainResult | null>;
  /** Stops the upload in flight (the app left the foreground); the capture stays queued. */
  abort(): void;
}

export function createForegroundDrain(deps: ForegroundDrainDeps): ForegroundDrain {
  return {
    async start(options) {
      if (!(deps.allowed?.() ?? true)) return null;
      try {
        return await deps.runner.drain(options);
      } catch {
        return null;
      }
    },
    abort() { deps.runner.abort(); },
  };
}
