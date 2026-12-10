import { GMAIL_POLL_INTERVAL_MINUTES } from '@dude-devtools/contracts/hub';

/**
 * The Gmail poll as a queue job (32-SS3, Milestone 907, PD-192, PD-199): the `mail.poll` kind, scheduled every five minutes by the queue runner like the link-fetch sweep, with the scheduler's
 * idempotency key so only one sweep is queued or running at a time. Kept apart from the connector so `queue/` imports a constant, not the service.
 */
export const MAIL_POLL_KIND = 'mail.poll';
export const MAIL_POLL_INTERVAL_MS = GMAIL_POLL_INTERVAL_MINUTES * 60_000;
/** One sweep may poll five accounts, each up to its per-run cap, and parse every message in the worker pool. */
export const GMAIL_POLL_JOB_TIMEOUT_MS = 15 * 60_000;
