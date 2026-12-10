import Type, { type Static } from 'typebox';
import { HUB_SAVESPHERE_PATH } from './savesphere-notes.schema.js';

/**
 * The `save@` mail Worker deploy action (32-SS3, Milestone 906, PD-192): the Hub uploads the Cloudflare Email Worker it embeds and routes `save@<domain>` to it, through the Cloudflare
 * API (no wrangler).
 *
 * - `POST /api/v1/savesphere/mail/worker/deploy`   the OWNER plus step-up. The body carries a short-lived Cloudflare API token that is WRITE-ONLY: it is held in memory for this one
 *   request, sent only to `api.cloudflare.com` and never stored, logged, audited, queued or echoed. The Hub itself mints the Worker's `ingest:mail` token (labelled
 *   `MAIL_WORKER_TOKEN_LABEL`), hands it to Cloudflare as the Worker's secret binding and revokes the one a previous run made (rotation); no secret is in the response.
 *
 * The answer is closed words only: a `result` and one outcome per step. It never carries a zone id, an account id, a domain, an address, a Cloudflare message or a token. A re-run UPDATES
 * the Worker and the routing rule (it never duplicates a rule). The deploy never turns Email Routing on: when it is off the answer is `email-routing-off` and nothing was uploaded.
 */
export const HUB_SAVESPHERE_MAIL_WORKER_DEPLOY_PATH = `${HUB_SAVESPHERE_PATH}/mail/worker/deploy`;

/** The Worker's script name in the owner's Cloudflare account. */
export const MAIL_WORKER_SCRIPT_NAME = 'dude-devtools-savesphere-mail';
/** The label of the ingest token the deploy mints; a re-run revokes the live tokens with exactly this label. */
export const MAIL_WORKER_TOKEN_LABEL = 'SaveSphere mail Worker';
/** The local part of the address the rule routes (`save@<domain>`). */
export const MAIL_WORKER_LOCAL_PART = 'save';

export const MAIL_WORKER_STEPS = ['zone', 'email-routing', 'worker', 'secret', 'rule'] as const;
export type MailWorkerStep = (typeof MAIL_WORKER_STEPS)[number];
/** What happened at a step: `skipped` is a step that was never reached. */
export const MAIL_WORKER_STEP_OUTCOMES = ['ok', 'created', 'updated', 'failed', 'skipped'] as const;
export type MailWorkerStepOutcome = (typeof MAIL_WORKER_STEP_OUTCOMES)[number];

/**
 * `deployed`; `email-routing-off` (enable Email Routing once in the Cloudflare dashboard, then run again: nothing was uploaded); `zone-not-found` (no such zone visible to the token);
 * `token-rejected` (Cloudflare refused the token itself, 401); `permission-denied` (the token lacks a permission, 403: the failed step says which call); `cloudflare-rate-limited` (429);
 * `cloudflare-unavailable` (a network error, a timeout or a 5xx); `cloudflare-refused` (any other refusal); `ingest-token-limit` (the Hub holds the maximum number of live ingest tokens).
 */
export const MAIL_WORKER_RESULTS = [
  'deployed', 'email-routing-off', 'zone-not-found', 'token-rejected', 'permission-denied', 'cloudflare-rate-limited', 'cloudflare-unavailable', 'cloudflare-refused', 'ingest-token-limit',
] as const;
export type MailWorkerResult = (typeof MAIL_WORKER_RESULTS)[number];

const strEnum = <T extends string>(values: readonly T[]) => Type.Unsafe<T>({ type: 'string', enum: [...values] });

/** A Cloudflare API token as the dashboard issues it: URL-safe characters only, so it can never break a header. */
export const MAIL_WORKER_API_TOKEN_PATTERN = '^[A-Za-z0-9_-]{20,128}$';
/** A DNS name in lower case (an internationalised name in its `xn--` form), at least two labels. */
export const MAIL_WORKER_DOMAIN_PATTERN = String.raw`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`;

export const MailWorkerDeployRequest = Type.Object(
  {
    /** Write-only and short lived: Account `Workers Scripts Write`; Zone `Email Routing Rules Write`, `Zone Read`, `Zone Settings Read`, scoped to the one account and zone. */
    apiToken: Type.String({ pattern: MAIL_WORKER_API_TOKEN_PATTERN }),
    /** The zone's domain; the rule routes `save@<domain>`. */
    domain: Type.String({ maxLength: 253, pattern: MAIL_WORKER_DOMAIN_PATTERN }),
    /** The public https origin where the Worker reaches this Hub (a host name, no path, no credentials; a loopback or private address is a 400). */
    hubUrl: Type.String({ minLength: 9, maxLength: 253, pattern: '^https://' }),
    /** Optional: a verified Email Routing destination address. Set = `ON_FAILURE=forward` (a transient Hub failure forwards the message there instead of making the sender retry). */
    forwardTo: Type.Optional(Type.String({ minLength: 3, maxLength: 254 })),
  },
  { additionalProperties: false },
);
export type MailWorkerDeployRequest = Static<typeof MailWorkerDeployRequest>;

export const MailWorkerDeployStep = Type.Object({ step: strEnum(MAIL_WORKER_STEPS), outcome: strEnum(MAIL_WORKER_STEP_OUTCOMES) }, { additionalProperties: false });
export type MailWorkerDeployStep = Static<typeof MailWorkerDeployStep>;

export const MailWorkerDeployResponse = Type.Object(
  {
    result: strEnum(MAIL_WORKER_RESULTS),
    /** Every step in order, with `skipped` for the ones never reached. */
    steps: Type.Array(MailWorkerDeployStep, { minItems: MAIL_WORKER_STEPS.length, maxItems: MAIL_WORKER_STEPS.length }),
    /** True when this run revoked the ingest token a previous run had made. */
    rotated: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type MailWorkerDeployResponse = Static<typeof MailWorkerDeployResponse>;
