import { captureLinkPath, parseCaptureLink, type CaptureLink } from './capture-link';
import { reconcileCaptureQueue, type ReconcileResult } from './reconcile';
import type { CaptureQueueStore } from './store';

/**
 * Hooks the Android capture intake into the part A queue store (32-SS3, Milestone 902, PD-186). The Kotlin share activity and the trampoline run outside JavaScript and leave two things
 * behind: complete capture directories in the file queue, and (for the widget and the tile) a pending launch link in process memory. On app open and on every return to the foreground
 * this pulls the link (`takeLaunchRequest`, returned and cleared) and opens the capture route, then runs the reconciliation of the queue: sweep dead `.partial` copies, read the queue,
 * fail what can never be sent. It never uploads itself (the Kotlin job of Milestone 903 does; `onReconciled` is where the app asks it to look), never reads a file's content and never logs a link, a path or an error message.
 */
export interface CaptureLaunchPort {
  /** Returns and clears the pending capture link, or null. */
  take(): string | null;
  /** Calls [listener] (no payload) when a link arrives while the app runs; the listener then calls `take`. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export interface CaptureIntakeDeps {
  readonly launch: CaptureLaunchPort;
  readonly store: CaptureQueueStore;
  readonly now: () => number;
  /** Opens a route path (`/savesphere/capture?mode=note`). Called at most once per run. */
  readonly navigate: (path: string, link: CaptureLink) => void;
  /** After every pass that read the queue: the app-open hook asks the upload job to look when captures wait. Never throws into the pass. */
  readonly onReconciled?: (queue: ReconcileResult) => void;
}

export interface CaptureIntakeOutcome {
  /** The link that was opened, if a launch request was pending and valid. */
  readonly opened: CaptureLink | null;
  /** The reconciled queue, or null when the queue could not be read (the next run tries again). */
  readonly queue: ReconcileResult | null;
}

export interface CaptureIntake {
  /** One pass: pull the launch request, then reconcile. Runs are serialised: a call during a run returns that run. */
  run(): Promise<CaptureIntakeOutcome>;
  /** Runs now and again whenever a launch request arrives while the app runs; returns the stop function. The caller also calls [run] on every return to the foreground. */
  start(): () => void;
  /** The newest reconciled queue, for a screen that opens later. */
  latest(): ReconcileResult | null;
}

export function createCaptureIntake(deps: CaptureIntakeDeps): CaptureIntake {
  let running: Promise<CaptureIntakeOutcome> | null = null;
  let latest: ReconcileResult | null = null;

  function pull(): CaptureLink | null {
    let raw: string | null;
    try { raw = deps.launch.take(); } catch { return null; }
    if (raw === null) return null;
    const link = parseCaptureLink(raw);
    if (link === null) return null;
    try { deps.navigate(captureLinkPath(link), link); } catch { /* the router is not ready; the owner opens the capture screen from the app */ }
    return link;
  }

  async function pass(): Promise<CaptureIntakeOutcome> {
    const opened = pull();
    let queue: ReconcileResult | null = null;
    try {
      queue = await reconcileCaptureQueue(deps.store, deps.now());
      latest = queue;
    } catch {
      queue = null;
    }
    if (queue !== null) { try { deps.onReconciled?.(queue); } catch { /* the upload job is a courtesy to the pass */ } }
    return { opened, queue };
  }

  function run(): Promise<CaptureIntakeOutcome> {
    if (running !== null) {
      // A request that arrives during a reconcile must not wait for it: open it now, the running pass reconciles for both.
      pull();
      return running;
    }
    const current = pass().finally(() => { if (running === current) running = null; });
    running = current;
    return current;
  }

  return {
    run,
    start() {
      void run();
      return deps.launch.subscribe(() => { void run(); });
    },
    latest: () => latest,
  };
}
