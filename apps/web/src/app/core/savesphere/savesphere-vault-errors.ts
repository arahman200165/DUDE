import { mapSaveSphereError } from './savesphere-errors';
import { SaveSphereError, type SaveSphereErrorKind } from './savesphere.port';

/**
 * Fixed sentences for the vault's closed refusals (`VAULT_FAILURES` on the Hub). Like every sentence of this slice they never contain Hub text, a title, a field
 * value or a key, so any of them is safe in a live region.
 */
export const VAULT_REASON_MESSAGES: Readonly<Record<string, string>> = {
  'vault-locked': 'The vault is locked. Unlock it to continue.',
  'recovery-required': 'The Hub cannot open the vault with its own key (it was restored on another machine). Use your recovery key.',
  'vault-exists': 'A vault already exists on this Hub.',
  'no-vault': 'There is no vault yet. Create it first.',
  'step-up-required': 'Your password was not confirmed, so nothing was changed.',
  'invalid-recovery-key': 'That recovery key was not accepted.',
  'confirmation-required': 'The confirmation expired or was already used, so nothing was destroyed. Preview again.',
  'stale-plan': 'The vault changed since the preview, so nothing was destroyed. Preview again.',
  'limit-exceeded': 'That is over a vault limit (too many items, or an item or field is too large).',
  'locked-out': 'Too many wrong attempts. Wait a few minutes, then try again.',
};

const KIND_OF_REASON: Readonly<Record<string, SaveSphereErrorKind>> = {
  'vault-locked': 'conflict',
  'recovery-required': 'conflict',
  'vault-exists': 'conflict',
  'stale-plan': 'conflict',
  'no-vault': 'not-found',
};

interface ErrorShape {
  name?: unknown;
  status?: unknown;
  code?: unknown;
  reason?: unknown;
}

/**
 * Maps whatever the vault adapter or the api-client threw to a `SaveSphereError` with a fixed vault sentence. The Hub sends a closed `reason` for every refusal
 * (`vault-locked` is a 409, deliberately not the 423 of a password lockout), the step-up refusal only as a code, and anything else falls to the ordinary mapping.
 */
export function mapVaultError(error: unknown): SaveSphereError {
  if (error instanceof SaveSphereError) return error;
  const e = (typeof error === 'object' && error !== null ? error : {}) as ErrorShape;
  if (e.name === 'HubApiError' && typeof e.status === 'number') {
    const status = e.status;
    const reason = typeof e.reason === 'string' ? e.reason : e.code === 'step-up-required' ? 'step-up-required' : undefined;
    if (status === 423) return new SaveSphereError('rejected', VAULT_REASON_MESSAGES['locked-out']!, 'locked-out', status);
    if (reason !== undefined && VAULT_REASON_MESSAGES[reason] !== undefined) {
      return new SaveSphereError(KIND_OF_REASON[reason] ?? 'rejected', VAULT_REASON_MESSAGES[reason]!, reason, status);
    }
  }
  return mapSaveSphereError(error);
}

/** True when the vault answered that it is locked (the store drops everything it holds and shows the unlock prompt). */
export const isVaultLocked = (error: unknown): boolean => error instanceof SaveSphereError && error.reason === 'vault-locked';

/** True when the owner session is gone: nothing vault-related may stay in memory. */
export const isSessionGone = (error: unknown): boolean => error instanceof SaveSphereError && error.kind === 'unauthorized';
