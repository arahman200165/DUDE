import { IMAP_POLL_INTERVAL_MINUTES } from '@dude-devtools/contracts/hub';

/**
 * The IMAP poll rides the Gmail connector's queue job (32-SS3, Milestone 909, PD-192, PD-199): the `mail.poll` kind, every five minutes, runs Gmail, Microsoft Graph and IMAP in ONE sweep
 * (`queue/handlers.ts`). There is no `HUB_JOB_IDS` entry of its own and no second queue kind. The interval constant exists so a spec can pin that every provider shares one five-minute cadence.
 */
export const IMAP_POLL_INTERVAL_MS = IMAP_POLL_INTERVAL_MINUTES * 60_000;
