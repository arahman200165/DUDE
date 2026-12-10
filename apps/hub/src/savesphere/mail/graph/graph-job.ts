import { GRAPH_POLL_INTERVAL_MINUTES } from '@dude-devtools/contracts/hub';

/**
 * The Microsoft Graph poll rides the Gmail connector's queue job (32-SS3, Milestone 908, PD-192, PD-199): the `mail.poll` kind, every five minutes, runs Gmail first and Graph second in ONE sweep
 * (`queue/handlers.ts`). There is no `HUB_JOB_IDS` entry of its own and no second queue kind. The interval constant exists so a spec can pin that both providers share one five-minute cadence.
 */
export const GRAPH_POLL_INTERVAL_MS = GRAPH_POLL_INTERVAL_MINUTES * 60_000;
