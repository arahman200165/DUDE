import {
  MAIL_ALLOWLIST_MAX, MAIL_DROP_REASONS, MAIL_WORKER_API_TOKEN_PATTERN, MAIL_WORKER_DOMAIN_PATTERN, MAIL_WORKER_LOCAL_PART, MAIL_WORKER_STEPS, normalizeMailAddress, normalizeMailAllowlistEntry,
  type MailDropReason, type MailSettingsResponse, type MailWorkerDeployRequest, type MailWorkerDeployResponse, type MailWorkerResult, type MailWorkerStep, type MailWorkerStepOutcome,
} from '@dude-devtools/contracts/hub';

/**
 * The pure rules of Settings > SaveSphere > Mail (32-SS3, Milestone 907 part B; PD-192): the counters, the sender allowlist editor and the "Set up save@ with Cloudflare" form. No signal, no network: the
 * panel calls the `HubAdminPort` and these only decide what is shown, what is valid and what each closed word from the Hub means. Every sentence is fixed text; nothing the Hub or Cloudflare wrote is
 * ever shown. The Cloudflare API token is not modelled here at all: it exists only as the value of one password input and is read once, at the confirm click (see the panel).
 */

/** Destructive-Action Contract class of the deploy: it writes to the owner's Cloudflare account (a Worker, its secret and a routing rule) and mints and revokes an ingest token. */
export const MAIL_DEPLOY_CONSEQUENCE_CLASS = ['remote-write', 'secret-management'] as const;
export const MAIL_DEPLOY_ACTION = 'savesphere.mail-worker-deploy';

// ---- Counters ----------------------------------------------------------------------------------------------------------------------------------

/** Plain-language words for the Hub's closed drop reasons. */
export const MAIL_DROP_REASON_LABELS: Readonly<Record<MailDropReason, string>> = {
  unauthenticated: 'Sender could not be verified',
  'sender-not-allowed': 'Sender is not on your allowlist',
  unparseable: 'Could not be read as an email',
  'too-large': 'Larger than 25 MB',
  'no-sender': 'No sender address',
};

export const MAIL_DROP_REASON_HINTS: Readonly<Record<MailDropReason, string>> = {
  unauthenticated: 'The message did not pass the DKIM or DMARC checks, so its From address cannot be trusted.',
  'sender-not-allowed': 'The sender passed the checks but is not in the list below.',
  unparseable: 'The message was damaged or built in a way that could not be read safely.',
  'too-large': 'Cloudflare and the Hub both stop at 25 MB for one message.',
  'no-sender': 'The message has no usable From address.',
};

export interface MailCounterRow { readonly key: string; readonly label: string; readonly hint: string; readonly count: number }

export interface MailStatusView {
  readonly accepted: number;
  readonly duplicates: number;
  readonly droppedTotal: number;
  readonly reasons: readonly MailCounterRow[];
  readonly lastReceived: string;
  readonly lastAccepted: string;
  readonly nothingYet: boolean;
}

const formatWhen = (iso: string | null): string => {
  if (iso === null) return 'never';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'unknown' : date.toLocaleString();
};

/** The counters as rows: accepted and repeated mail, then each drop reason (an unknown count from a newer Hub reads as zero). */
export function toMailStatusView(settings: MailSettingsResponse): MailStatusView {
  const reasons = MAIL_DROP_REASONS.map((reason): MailCounterRow => ({ key: reason, label: MAIL_DROP_REASON_LABELS[reason], hint: MAIL_DROP_REASON_HINTS[reason], count: settings.dropped[reason] ?? 0 }));
  const droppedTotal = reasons.reduce((sum, row) => sum + row.count, 0);
  return {
    accepted: settings.accepted,
    duplicates: settings.duplicates,
    droppedTotal,
    reasons,
    lastReceived: formatWhen(settings.lastReceivedAt),
    lastAccepted: formatWhen(settings.lastAcceptedAt),
    nothingYet: settings.accepted === 0 && settings.duplicates === 0 && droppedTotal === 0 && settings.lastReceivedAt === null,
  };
}

// ---- Sender allowlist --------------------------------------------------------------------------------------------------------------------------

export const ALLOWLIST_FORMAT_MESSAGE =
  'Use an exact address (alice@example.com) or a whole domain (@example.com). No wildcard, name or spaces; a non-English domain must be in its xn-- form.';
export const ALLOWLIST_EMPTY_BANNER = 'No mail is accepted until at least one sender is allowed. Every message sent to save@ is dropped while this list is empty.';
export const ALLOWLIST_EMPTY_DRAFT_WARNING = 'Saving an empty list stops all mail from being accepted.';
export const ALLOWLIST_DOMAIN_NOTE = 'An @domain entry covers that domain only, not its subdomains. A message must also pass the sender checks (DKIM or DMARC) to be kept.';

export type AllowlistCheck = { readonly ok: true; readonly entries: readonly string[] } | { readonly ok: false; readonly message: string };

/** Splits pasted text on commas, semicolons and whitespace. */
export const splitAllowlistInput = (value: string): string[] => value.split(/[\s,;]+/).filter((part) => part !== '');

/**
 * Adds what was typed or pasted (one or several entries) to `existing`. Atomic: if any entry is malformed, a duplicate or would push the list over the Hub's limit nothing is added and the message names
 * the first problem. Entries are trimmed and lower-cased exactly as the Hub does it, and a duplicate within the input counts too.
 */
export function checkAllowlistToAdd(value: string, existing: readonly string[]): AllowlistCheck {
  const parts = splitAllowlistInput(value);
  if (parts.length === 0) return { ok: false, message: 'Enter a sender address or an @domain to allow.' };
  const added: string[] = [];
  for (const part of parts) {
    const entry = normalizeMailAllowlistEntry(part);
    if (entry === null) return { ok: false, message: `"${part.length > 60 ? `${part.slice(0, 60)}…` : part}" is not valid. ${ALLOWLIST_FORMAT_MESSAGE}` };
    if (existing.includes(entry) || added.includes(entry)) return { ok: false, message: `${entry} is already on the list.` };
    added.push(entry);
  }
  if (existing.length + added.length > MAIL_ALLOWLIST_MAX) return { ok: false, message: `The list holds at most ${MAIL_ALLOWLIST_MAX} entries. Remove one first.` };
  return { ok: true, entries: [...existing, ...added] };
}

/** The Hub keeps the list sorted; the editor shows it the same way so a saved list never reorders under the owner. */
export const sortAllowlist = (entries: readonly string[]): string[] => [...entries].sort();

// ---- Cloudflare setup form ---------------------------------------------------------------------------------------------------------------------

/** The exact permissions the API token needs (PD-192; the owner creates it in the Cloudflare dashboard and deletes it afterwards). */
export const CLOUDFLARE_TOKEN_PERMISSIONS: ReadonlyArray<{ readonly scope: 'Account' | 'Zone'; readonly permission: string }> = [
  { scope: 'Account', permission: 'Workers Scripts: Write' },
  { scope: 'Zone', permission: 'Email Routing Rules: Write' },
  { scope: 'Zone', permission: 'Zone: Read' },
  { scope: 'Zone', permission: 'Zone Settings: Read' },
];

export const CLOUDFLARE_DISCLOSURE =
  'Cloudflare handles your mail in transit: it receives every message sent to save@ and runs the Worker that forwards it to this Hub. DUDE-DevTools adds no other mail service. Anyone who can send to that address can reach the Hub only through the sender checks and your allowlist.';
export const CLOUDFLARE_ONE_TIME_STEP =
  'One step you do yourself, once: in the Cloudflare dashboard open your domain, go to Email and then Email Routing, and enable it. DUDE-DevTools never turns it on for you; setup stops with a clear message until it is on.';
export const CLOUDFLARE_TOKEN_NOTE =
  'The token is sent to the Hub for this one setup, passed on to Cloudflare and then forgotten. It is never saved, logged or shown again. Create it for this purpose, limit it to your one account and zone, and delete it in Cloudflare when setup has finished.';

export interface MailDeployForm {
  readonly domain: string;
  readonly hubUrl: string;
  readonly forwardTo: string;
}

export const EMPTY_MAIL_DEPLOY_FORM: MailDeployForm = { domain: '', hubUrl: '', forwardTo: '' };

const PRIVATE_V4 = /^(?:10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

/** Whether a host name could be reached from the public internet at all (the Hub makes the same check and a Worker cannot reach anything else). */
export function isPublicHubHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (!lower.includes('.')) return false;
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local') || lower.endsWith('.internal') || lower.endsWith('.lan')) return false;
  if (lower.startsWith('[') || lower.includes(':')) return false;
  if (PRIVATE_V4.test(lower)) return false;
  return true;
}

/** The Hub address to offer: this page's own origin when it is https and publicly named, otherwise empty (a localhost or LAN address cannot be reached by Cloudflare). */
export function defaultHubUrl(origin: string | undefined): string {
  if (origin === undefined) return '';
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && isPublicHubHost(url.hostname) ? url.origin : '';
  } catch {
    return '';
  }
}

/** The Hub origin to send: trimmed with one trailing slash dropped (the Hub refuses a path). */
export const normalizeHubUrl = (value: string): string => value.trim().replace(/\/$/, '');

export function validateHubUrl(value: string): string | null {
  const text = normalizeHubUrl(value);
  if (text === '') return 'Enter the public https address of this Hub.';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return 'That is not a web address. Use the form https://hub.example.com.';
  }
  if (url.protocol !== 'https:') return 'The Hub address must start with https://. Cloudflare will not post mail to an unencrypted address.';
  if (url.username !== '' || url.password !== '') return 'Leave user name and password out of the address.';
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return 'Use the Hub address only, with no path or query.';
  if (!isPublicHubHost(url.hostname)) return 'Cloudflare must be able to reach this address from the internet. A localhost, .local or private address will not work.';
  return null;
}

export const normalizeDomain = (value: string): string => value.trim().toLowerCase();

export function validateDomain(value: string): string | null {
  const domain = normalizeDomain(value);
  if (domain === '') return 'Enter the domain that is in your Cloudflare account, for example example.com.';
  if (domain.length > 253 || !new RegExp(MAIL_WORKER_DOMAIN_PATTERN).test(domain)) return 'Enter the domain only (example.com): no address, https:// or path. A non-English domain must be in its xn-- form.';
  return null;
}

export function validateForwardTo(value: string): string | null {
  if (value.trim() === '') return null;
  return normalizeMailAddress(value) === null ? 'Enter one full email address, or leave this empty.' : null;
}

/** The API token pattern the Hub accepts; used only to say "looks right" or not, never to keep the value. */
export type TokenShape = 'empty' | 'invalid' | 'ok';
export function tokenShape(value: string): TokenShape {
  if (value === '') return 'empty';
  return new RegExp(MAIL_WORKER_API_TOKEN_PATTERN).test(value) ? 'ok' : 'invalid';
}

export const TOKEN_SHAPE_MESSAGE = 'That does not look like a Cloudflare API token (20 to 128 letters, digits, dashes or underscores, with no spaces).';

/** The first thing wrong with the form, or null. The token is judged separately (`tokenShape`) because it never enters a signal. */
export function validateDeployForm(form: MailDeployForm): string | null {
  return validateDomain(form.domain) ?? validateHubUrl(form.hubUrl) ?? validateForwardTo(form.forwardTo);
}

/** The form as the Hub takes it, minus the token (the caller adds it at the moment of sending). */
export function toDeployDetails(form: MailDeployForm): Omit<MailWorkerDeployRequest, 'apiToken'> {
  const forwardTo = normalizeMailAddress(form.forwardTo);
  return { domain: normalizeDomain(form.domain), hubUrl: normalizeHubUrl(form.hubUrl), ...(forwardTo === null ? {} : { forwardTo }) };
}

export interface DeployPreview {
  readonly address: string;
  readonly lines: readonly string[];
  readonly forwardTo: string | null;
}

/** Step one of the contract: what the run will create or update, in Cloudflare and on this Hub. Nothing has been sent. */
export function describeDeployPreview(details: Omit<MailWorkerDeployRequest, 'apiToken'>): DeployPreview {
  const address = `${MAIL_WORKER_LOCAL_PART}@${details.domain}`;
  const forwardTo = details.forwardTo ?? null;
  return {
    address,
    forwardTo,
    lines: [
      `Look up ${details.domain} in your Cloudflare account and check that Email Routing is on. Nothing is changed if it is off.`,
      'Create the Email Worker "dude-devtools-savesphere-mail", or update it if it is already there, with this Hub as its destination.',
      'Create a new mail-only access key on this Hub, give it to the Worker as a secret, and revoke the key an earlier setup made.',
      `Create or update the Email Routing rule that sends ${address} to the Worker.`,
      forwardTo === null
        ? 'If this Hub cannot be reached when a message arrives, the sender is asked to retry later.'
        : 'If this Hub cannot be reached when a message arrives, the message is forwarded to the address above instead.',
    ],
  };
}

// ---- Result ------------------------------------------------------------------------------------------------------------------------------------

export const MAIL_STEP_LABELS: Readonly<Record<MailWorkerStep, string>> = {
  zone: 'Find the domain in Cloudflare',
  'email-routing': 'Check that Email Routing is on',
  worker: 'Upload the Email Worker',
  secret: 'Give the Worker its access key',
  rule: 'Route save@ to the Worker',
};

export const MAIL_STEP_OUTCOME_LABELS: Readonly<Record<MailWorkerStepOutcome, string>> = {
  ok: 'Done',
  created: 'Created',
  updated: 'Updated',
  failed: 'Failed',
  skipped: 'Not reached',
};

export interface DeployStepRow { readonly step: MailWorkerStep; readonly label: string; readonly outcome: MailWorkerStepOutcome; readonly outcomeLabel: string }

export interface DeployResultView {
  readonly success: boolean;
  readonly headline: string;
  readonly instruction: string | null;
  readonly steps: readonly DeployStepRow[];
  readonly rotated: boolean;
}

const RESULT_HEADLINES: Readonly<Record<MailWorkerResult, string>> = {
  deployed: 'save@ is set up. Messages from allowed senders now arrive as notes in your inbox.',
  'email-routing-off': 'Email Routing is not turned on for this domain, so nothing was set up.',
  'zone-not-found': 'That domain is not visible to this token.',
  'token-rejected': 'Cloudflare did not accept the API token.',
  'permission-denied': 'The token does not have a permission this setup needs.',
  'cloudflare-rate-limited': 'Cloudflare is limiting requests right now.',
  'cloudflare-unavailable': 'Cloudflare could not be reached, or had a problem.',
  'cloudflare-refused': 'Cloudflare refused one of the requests.',
  'ingest-token-limit': 'This Hub already has the most access keys it allows.',
};

const RESULT_INSTRUCTIONS: Readonly<Record<MailWorkerResult, string | null>> = {
  deployed: null,
  'email-routing-off': 'Enable Email Routing once in the Cloudflare dashboard (your domain, then Email, then Email Routing). Then run this setup again with a new or the same token.',
  'zone-not-found': 'Check the domain spelling, and that the token is limited to the account and zone that hold it.',
  'token-rejected': 'Create a new API token with the permissions listed above and paste it again. Tokens are not kept, so it has to be entered for every run.',
  'permission-denied': 'Add the missing permission from the list above to the token (or create a new one), then run this again. The step marked Failed shows where it stopped.',
  'cloudflare-rate-limited': 'Wait a minute and try again.',
  'cloudflare-unavailable': 'Try again in a few minutes. Your earlier setup, if there was one, keeps working.',
  'cloudflare-refused': 'Nothing more can be said here by design. Check the token and the domain, then try again.',
  'ingest-token-limit': 'Revoke access keys you no longer use under Capture tokens, then run this again.',
};

/** The response as the checklist and the sentences the panel draws. */
export function toDeployResultView(response: MailWorkerDeployResponse): DeployResultView {
  const outcomeOf = (step: MailWorkerStep): MailWorkerStepOutcome => response.steps.find((row) => row.step === step)?.outcome ?? 'skipped';
  return {
    success: response.result === 'deployed',
    headline: RESULT_HEADLINES[response.result] ?? 'The Hub answered with a result this page does not know. Check Capture tokens and Cloudflare before running it again.',
    instruction: RESULT_INSTRUCTIONS[response.result] ?? null,
    steps: MAIL_WORKER_STEPS.map((step) => ({ step, label: MAIL_STEP_LABELS[step], outcome: outcomeOf(step), outcomeLabel: MAIL_STEP_OUTCOME_LABELS[outcomeOf(step)] })),
    rotated: response.rotated,
  };
}
