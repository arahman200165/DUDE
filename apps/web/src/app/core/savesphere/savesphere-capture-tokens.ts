import { INGEST_LABEL_MAX, INGEST_MAX_EXPIRY_DAYS, INGEST_ORIGINS_MAX, isIngestOrigin, type IngestScope } from '@dude-devtools/contracts/hub';

/**
 * The pure rules of Settings > SaveSphere > Capture tokens and Extension origins (32-SS3, Milestone 900 part B; PD-189). No signal, no network: the panels call the `HubAdminPort` and these only decide
 * what is offered, what is valid and what the copyable examples say. Every sentence is fixed text.
 */

/** The scopes a new token can be given (`ingest:ping` is the SS1 scaffold: old tokens keep it, new ones are not offered it; `ingest:mail` is the Email Worker's token and is held alone). */
export const CAPTURE_TOKEN_SCOPE_OPTIONS: ReadonlyArray<{ readonly scope: IngestScope; readonly label: string; readonly hint: string }> = [
  { scope: 'ingest:capture', label: 'Capture', hint: 'Text and links (POST /api/v1/ingest/captures).' },
  { scope: 'ingest:upload', label: 'Upload', hint: 'Files, with the resumable upload routes. A file capture needs both scopes.' },
  { scope: 'ingest:mail', label: 'Mail', hint: 'The Cloudflare Email Worker only (POST /api/v1/ingest/mail). A mail token holds no other scope.' },
];

const SCOPE_LABELS: Readonly<Record<string, string>> = { 'ingest:ping': 'Ping', 'ingest:capture': 'Capture', 'ingest:upload': 'Upload', 'ingest:mail': 'Mail' };

/** The chip text of a scope; an unknown one (a newer Hub) is shown as the scope name itself, never hidden. */
export const scopeLabel = (scope: string): string => SCOPE_LABELS[scope] ?? scope;

/** Preset expiry choices of the create form (days; null is "no expiry"). */
export const CAPTURE_TOKEN_EXPIRY_CHOICES: ReadonlyArray<{ readonly days: number | null; readonly label: string }> = [
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 365, label: '1 year' },
  { days: null, label: 'No expiry' },
];

export interface CaptureTokenForm {
  readonly label: string;
  readonly scopes: readonly IngestScope[];
  readonly expiresInDays: number | null;
}

export const EMPTY_CAPTURE_TOKEN_FORM: CaptureTokenForm = { label: '', scopes: ['ingest:capture'], expiresInDays: 90 };

/** The reason a token cannot be created yet, or null when the form is valid. */
export function validateCaptureTokenForm(form: CaptureTokenForm): string | null {
  const label = form.label.trim();
  if (label === '') return 'Give the token a name so you can tell it apart later.';
  if (label.length > INGEST_LABEL_MAX) return `The name can be at most ${INGEST_LABEL_MAX} characters.`;
  if (form.scopes.length === 0) return 'Choose at least one scope.';
  if (form.scopes.includes('ingest:mail') && form.scopes.length > 1) return 'A mail token holds no other scope: create a separate token for capture or upload.';
  if (form.expiresInDays !== null && (!Number.isInteger(form.expiresInDays) || form.expiresInDays < 1 || form.expiresInDays > INGEST_MAX_EXPIRY_DAYS)) {
    return `An expiry is 1 to ${INGEST_MAX_EXPIRY_DAYS} days.`;
  }
  return null;
}

/** The request body of the create call (scopes in the offered order, no expiry key for "no expiry"). */
export function toCreateRequest(form: CaptureTokenForm): { label: string; scopes: IngestScope[]; expiresInDays?: number } {
  const scopes = CAPTURE_TOKEN_SCOPE_OPTIONS.map((option) => option.scope).filter((scope) => form.scopes.includes(scope));
  return { label: form.label.trim(), scopes, ...(form.expiresInDays === null ? {} : { expiresInDays: form.expiresInDays }) };
}

/** Toggles a scope in the form, keeping the offered order. */
export function toggleScope(form: CaptureTokenForm, scope: IngestScope, on: boolean): CaptureTokenForm {
  const next = CAPTURE_TOKEN_SCOPE_OPTIONS.map((option) => option.scope).filter((candidate) => (candidate === scope ? on : form.scopes.includes(candidate)));
  return { ...form, scopes: next };
}

// ---- Extension origins -------------------------------------------------------------------------------------------------------------------------

export const ORIGIN_FORMAT_MESSAGE =
  'Use the extension origin exactly: chrome-extension:// followed by its 32-letter id (letters a to p), or moz-extension:// followed by its UUID. No path, port or wildcard.';

/** Trims, drops one trailing slash and lowercases (extension ids and UUIDs are lowercase; a pasted address often is not). */
export function normalizeOriginInput(value: string): string {
  return value.trim().replace(/\/$/, '').toLowerCase();
}

export type OriginCheck = { readonly ok: true; readonly origin: string } | { readonly ok: false; readonly message: string };

/** Whether `value` can be added to `existing`: an exact extension origin, not a duplicate, and the list stays within the Hub's limit. */
export function checkOriginToAdd(value: string, existing: readonly string[]): OriginCheck {
  const origin = normalizeOriginInput(value);
  if (origin === '') return { ok: false, message: 'Enter the extension origin to allow.' };
  if (!isIngestOrigin(origin)) return { ok: false, message: ORIGIN_FORMAT_MESSAGE };
  if (existing.includes(origin)) return { ok: false, message: 'That origin is already on the list.' };
  if (existing.length >= INGEST_ORIGINS_MAX) return { ok: false, message: `The list holds at most ${INGEST_ORIGINS_MAX} origins. Remove one first.` };
  return { ok: true, origin };
}

// ---- Copyable examples -------------------------------------------------------------------------------------------------------------------------

/** The only secret the examples ever carry: a placeholder. The real token is shown once, at creation, and is never put into an example. */
export const TOKEN_PLACEHOLDER = '<YOUR_INGEST_TOKEN>';

const captureUrl = (hubOrigin: string): string => `${hubOrigin.replace(/\/$/, '')}/api/v1/ingest/captures`;

export function curlExample(hubOrigin: string): string {
  return [
    `curl -X POST "${captureUrl(hubOrigin)}" \\`,
    `  -H "Authorization: Bearer ${TOKEN_PLACEHOLDER}" \\`,
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"idempotencyKey":"note-0001","channel":"ingest","text":"Remember this"}\'',
  ].join('\n');
}

export function powershellExample(hubOrigin: string): string {
  return [
    "$body = @{ idempotencyKey = \"note-$([guid]::NewGuid())\"; channel = 'ingest'; text = 'Remember this' } | ConvertTo-Json",
    `Invoke-RestMethod -Method Post -Uri "${captureUrl(hubOrigin)}" \``,
    `  -Headers @{ Authorization = 'Bearer ${TOKEN_PLACEHOLDER}' } -ContentType 'application/json' -Body $body`,
  ].join('\n');
}

/** The Tasker recipe (PD-189): the same request as one HTTP Request action. */
export const TASKER_NOTE =
  'Tasker: add an HTTP Request action with Method POST, the URL above, the header Authorization: Bearer plus your token, Content-Type application/json and the same JSON body. Use a new idempotencyKey for each capture (Tasker\'s %TIMES works), and the same one when you retry.';

export const BOOKMARKLET_NOTE =
  'The browser bookmarklet needs no token: it opens this Hub\'s capture page in a small window with your signed-in session. You will find it on the Capture page (SaveSphere > Capture).';

export function whenSecretIsShown(): string {
  return 'Copy the token now. It is shown only once and cannot be read again; if you lose it, create a replacement and revoke this one.';
}
