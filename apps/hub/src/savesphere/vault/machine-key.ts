import type { HubPaths } from '../../config/data-dir.js';
import { createSecretStore } from '../../secrets/secret-store.js';
import type { SecretStore, SecretStoreOptions } from '../../secrets/secret-store.js';
import { DATA_KEY_BYTES } from './crypto.js';

/**
 * The vault's MACHINE key (32-SS2, Milestone 882, PD-175): the key that seals the vault's primary wrap, held in the Hub secret store (purpose
 * `savesphere.vaultMachineKey`: DPAPI LocalMachine with its own entropy on Windows, a mode-0600 file in a mode-0700 directory on Linux and Docker). This is the
 * existing wrapping primitive, reused rather than reimplemented (`master-key.ts` is the same pattern for the backup master key).
 *
 * The key never travels in a backup (the secrets directory is never backed up) and DPAPI blobs are unreadable on another machine, so a restore elsewhere finds the
 * primary wrap scrubbed AND this key absent, and the vault opens only with the recovery key. Threat note (PD-175): DPAPI LocalMachine protects against off-machine
 * theft only, the 0600 fallback is weaker, and code running as the Hub service account can read this key.
 *
 * Boundary: only the vault service wiring and the specs import this module; request handlers never do (`secrets.spec.ts`). The key is never logged, audited,
 * returned or put in an error message.
 */
export interface VaultMachineKeyStore {
  exists(): boolean;
  /** A copy of the key (the caller zeroes it), or null when none is stored; throws a value-free error when it is unreadable. */
  load(): Uint8Array | null;
  save(key: Uint8Array): void;
  /** True when a key was stored. */
  clear(): boolean;
}

export const VAULT_MACHINE_KEY_PURPOSE = 'savesphere.vaultMachineKey' as const;

const unreadable = (): Error => new Error('The stored vault machine key is unreadable or corrupt; open the vault with the recovery key.');

export function createVaultMachineKeyStore(store: Pick<SecretStore, 'get' | 'put' | 'delete' | 'status'>): VaultMachineKeyStore {
  return {
    exists: () => store.status()[VAULT_MACHINE_KEY_PURPOSE].present,
    load() {
      let raw: Buffer | null;
      try {
        raw = store.get(VAULT_MACHINE_KEY_PURPOSE);
      } catch {
        throw unreadable();
      }
      if (raw === null) return null;
      const key = new Uint8Array(raw);
      raw.fill(0);
      if (key.length !== DATA_KEY_BYTES) {
        key.fill(0);
        throw unreadable();
      }
      return key;
    },
    save(key) {
      if (!(key instanceof Uint8Array) || key.length !== DATA_KEY_BYTES) throw new Error('The vault machine key must be 32 bytes.');
      store.put(VAULT_MACHINE_KEY_PURPOSE, key);
    },
    clear: () => store.delete(VAULT_MACHINE_KEY_PURPOSE),
  };
}

/** The production store under `<configDir>/secrets/` (DPAPI on Windows, the 0600 file fallback elsewhere). */
export function defaultVaultMachineKeyStore(paths: Pick<HubPaths, 'secretsDir'>, options: Omit<SecretStoreOptions, 'secretsDir'> = {}): VaultMachineKeyStore {
  return createVaultMachineKeyStore(createSecretStore({ secretsDir: paths.secretsDir, ...options }));
}
