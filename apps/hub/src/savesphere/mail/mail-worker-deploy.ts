import { isIP } from 'node:net';
import {
  MAIL_WORKER_LOCAL_PART, MAIL_WORKER_SCRIPT_NAME, MAIL_WORKER_STEPS, MAIL_WORKER_TOKEN_LABEL, normalizeMailAddress,
} from '@dude-devtools/contracts/hub';
import type { MailWorkerDeployRequest, MailWorkerDeployResponse, MailWorkerResult, MailWorkerStep, MailWorkerStepOutcome } from '@dude-devtools/contracts/hub';
import type { IngestTokenStore } from '../../ingest/ingest-tokens.js';
import { classifyAddress, isLocalHostName } from '../../net/safe-fetch/address.js';
import type { AuditInput } from '../../security/audit.js';
import { CloudflareError } from './cloudflare-client.js';
import type { CloudflareClientFactory } from './cloudflare-client.js';
import { EMAIL_WORKER_SOURCE } from './email-worker-source.generated.js';

/** A request the Hub refuses before it calls Cloudflare (a Hub URL a Worker cannot reach, an address that is not one): the route answers 400. Its message never repeats the input. */
export class MailWorkerRequestError extends Error {
  constructor(readonly field: 'hubUrl' | 'forwardTo', message: string) { super(message); this.name = 'MailWorkerRequestError'; }
}

export interface MailWorkerDeployOptions {
  /** The ingest token store (`savesphere.db`): the deploy mints the Worker's `ingest:mail` token and revokes the one a previous run made. */
  tokens: Pick<IngestTokenStore, 'create' | 'list' | 'revoke'>;
  /** Builds a Cloudflare client for ONE request's API token. The token is never stored by anything here. */
  cloudflare: CloudflareClientFactory;
  /** The Hub's audit writer (`dude-devtools.db`). */
  audit: (input: AuditInput) => void;
  now: () => number;
  /** The module to upload (default: the generated Email Worker); specs pass a short one. */
  source?: string;
}

export interface MailWorkerDeployer {
  deploy(request: MailWorkerDeployRequest, owner: { ownerId: string }): Promise<MailWorkerDeployResponse>;
}

/**
 * The Hub origin a Worker will call: https, a public host name (or a public IP literal), no credentials, no path, no query. Returns the origin without a trailing slash, or `null`.
 * A loopback, private or local-name host can never be reached from Cloudflare, so it is refused here instead of producing a Worker that fails every message.
 */
export function workerHubOrigin(input: string): string | null {
  let url: URL;
  try { url = new URL(input); } catch { return null; }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.pathname !== '/') return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === '' || isLocalHostName(host)) return null;
  if (isIP(host) !== 0) return classifyAddress(host) === 'public' ? url.origin : null;
  return host.includes('.') ? url.origin : null;
}

const RESULT_OF_KIND: Record<CloudflareError['kind'], MailWorkerResult> = {
  unauthorized: 'token-rejected', forbidden: 'permission-denied', 'rate-limited': 'cloudflare-rate-limited', unavailable: 'cloudflare-unavailable', 'not-found': 'cloudflare-refused', refused: 'cloudflare-refused',
};

/**
 * The deploy (Milestone 906, PD-192): zone lookup, an Email Routing check, a module upload with its plain-text bindings, the `INGEST_TOKEN` secret and the routing rule for `save@<domain>`.
 *
 * - The deploy NEVER enables Email Routing: when it is off the run stops before anything is uploaded or minted and answers `email-routing-off`.
 * - The Worker's token is minted HERE (an `ingest:mail` token labelled `MAIL_WORKER_TOKEN_LABEL`) and only ever handed to Cloudflare as a secret binding. The one a previous run made is revoked once
 *   the new secret is set (rotation); a run that fails before that revokes the token it just minted, so a failed run leaves the old Worker working and no orphan token.
 * - A re-run finds the rule for the address and UPDATES it; it never creates a second one.
 * - The API token is used for this call and dropped. The answer and the audit row carry closed words only (never a token, an id, a domain, an address or a Cloudflare message).
 */
export function createMailWorkerDeployer(options: MailWorkerDeployOptions): MailWorkerDeployer {
  const source = options.source ?? EMAIL_WORKER_SOURCE;

  return {
    async deploy(request, owner) {
      const hubOrigin = workerHubOrigin(request.hubUrl);
      if (hubOrigin === null) throw new MailWorkerRequestError('hubUrl', 'The Hub URL must be a public https address a Cloudflare Worker can reach (no path, no credentials, not a local or private address).');
      let forwardTo: string | undefined;
      if (request.forwardTo !== undefined) {
        const normalized = normalizeMailAddress(request.forwardTo);
        if (normalized === null) throw new MailWorkerRequestError('forwardTo', 'The fallback address is not a valid mail address.');
        forwardTo = normalized;
      }
      const address = `${MAIL_WORKER_LOCAL_PART}@${request.domain.toLowerCase()}`;
      const cloudflare = options.cloudflare(request.apiToken);
      const outcomes = new Map<MailWorkerStep, MailWorkerStepOutcome>(MAIL_WORKER_STEPS.map((step) => [step, 'skipped']));
      let rotated = false;
      let minted: { id: string; secret: string } | undefined;
      let secretSet = false;
      let completed = false;

      const finish = (result: MailWorkerResult): MailWorkerDeployResponse => {
        const steps = MAIL_WORKER_STEPS.map((step) => ({ step, outcome: outcomes.get(step)! }));
        completed = true;
        try {
          options.audit({
            event: 'savesphere.mail-worker-deployed', outcome: result === 'deployed' ? 'success' : 'failure', actorKind: 'owner', actorId: owner.ownerId, now: options.now(),
            detail: { result, steps: steps.map((s) => `${s.step}:${s.outcome}`), rotated, forward: forwardTo !== undefined },
          });
        } catch { /* an audit failure never turns a finished deploy into an error */ }
        return { result, steps, rotated };
      };
      const fail = (step: MailWorkerStep, error: unknown): MailWorkerDeployResponse => {
        if (!(error instanceof CloudflareError)) throw error;
        outcomes.set(step, 'failed');
        return finish(RESULT_OF_KIND[error.kind]);
      };

      try {
        let zone;
        try { zone = await cloudflare.findZone(request.domain.toLowerCase()); } catch (error) { return fail('zone', error); }
        if (zone === null) { outcomes.set('zone', 'failed'); return finish('zone-not-found'); }
        outcomes.set('zone', 'ok');

        let enabled: boolean;
        try { enabled = await cloudflare.emailRoutingEnabled(zone.zoneId); } catch (error) { return fail('email-routing', error); }
        if (!enabled) { outcomes.set('email-routing', 'failed'); return finish('email-routing-off'); }
        outcomes.set('email-routing', 'ok');

        const previous = options.tokens.list().filter((token) => token.label === MAIL_WORKER_TOKEN_LABEL && token.state === 'active');
        const created = options.tokens.create(owner.ownerId, { label: MAIL_WORKER_TOKEN_LABEL, scopes: ['ingest:mail'] });
        if (created.status === 'limit') return finish('ingest-token-limit');
        minted = { id: created.info.id, secret: created.secret };

        const bindings = [{ name: 'HUB_URL', text: hubOrigin }, ...(forwardTo === undefined ? [] : [{ name: 'ON_FAILURE', text: 'forward' }, { name: 'FORWARD_TO', text: forwardTo }])];
        try { await cloudflare.uploadWorker(zone.accountId, { scriptName: MAIL_WORKER_SCRIPT_NAME, moduleSource: source, bindings }); } catch (error) { return fail('worker', error); }
        outcomes.set('worker', 'ok');

        try { await cloudflare.putWorkerSecret(zone.accountId, MAIL_WORKER_SCRIPT_NAME, 'INGEST_TOKEN', minted.secret); } catch (error) { return fail('secret', error); }
        secretSet = true;
        outcomes.set('secret', 'ok');
        // The Worker now holds the new token: the earlier one is dead weight and is revoked, whatever happens to the rule.
        for (const old of previous) if (options.tokens.revoke(owner.ownerId, old.id).status === 'revoked') rotated = true;

        try {
          const existing = await cloudflare.findRule(zone.zoneId, address);
          if (existing === null) { await cloudflare.createRule(zone.zoneId, address, MAIL_WORKER_SCRIPT_NAME); outcomes.set('rule', 'created'); }
          else { await cloudflare.updateRule(zone.zoneId, existing.id, address, MAIL_WORKER_SCRIPT_NAME); outcomes.set('rule', 'updated'); }
        } catch (error) { return fail('rule', error); }
        return finish('deployed');
      } finally {
        // A run that never set the secret leaves the old Worker (and its token) untouched and revokes the token it minted.
        if (minted !== undefined && !secretSet) { try { options.tokens.revoke(owner.ownerId, minted.id); } catch { /* retried by the owner's token list */ } }
        if (!completed) {
          // An unexpected error (a bug, not a Cloudflare answer) still leaves one audit row, with no detail beyond the closed words.
          try { options.audit({ event: 'savesphere.mail-worker-deployed', outcome: 'failure', actorKind: 'owner', actorId: owner.ownerId, now: options.now(), detail: { result: 'internal-error', rotated } }); } catch { /* ignore */ }
        }
      }
    },
  };
}
