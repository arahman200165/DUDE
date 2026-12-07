import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hubPaths } from '../../config/data-dir.js';
import type { HubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../../savesphere-db/open.js';
import { createSaveSphereContext } from '../context.js';
import type { SaveSphereActor } from '../context.js';
import type { VaultMachineKeyStore } from './machine-key.js';
import { createVaultService } from './vault-service.js';
import type { VaultCaller } from './vault-types.js';

export const OWNER: SaveSphereActor = { kind: 'owner', id: 'owner-1' };

/** An in-memory machine key store with the same contract as the secret-store one (spec stand-in for DPAPI and the 0600 file). */
export function memoryMachineKeys(): VaultMachineKeyStore & { bytes(): Uint8Array | null; breakIt(): void } {
  let key: Uint8Array | null = null;
  let broken = false;
  return {
    exists: () => key !== null,
    load() {
      if (broken) throw new Error('unreadable');
      return key === null ? null : new Uint8Array(key);
    },
    save(next) { key = new Uint8Array(next); broken = false; },
    clear() { const had = key !== null; key = null; broken = false; return had; },
    bytes: () => key,
    breakIt() { broken = true; },
  };
}

/** Spec fixture: a real `savesphere.db` (all migrations), the vault service, a controllable clock and an in-memory machine key store. */
export function openVaultFixture(options: { idleMs?: number; start?: string; root?: string; machineKeys?: VaultMachineKeyStore & { bytes(): Uint8Array | null; breakIt(): void } } = {}) {
  const root = options.root ?? mkdtempSync(path.join(os.tmpdir(), 'ss-vault-'));
  const paths: HubPaths = hubPaths(root);
  const opened = openSaveSphereDb(paths);
  if (opened.status !== 'ready') throw new Error('expected ready');
  let clock = Date.parse(options.start ?? '2026-12-01T00:00:00.000Z');
  const ctx = createSaveSphereContext({ db: opened.store.db, now: () => clock });
  const machineKeys = options.machineKeys ?? memoryMachineKeys();
  const vault = createVaultService(ctx, { machineKeys, ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }) });
  return {
    root, paths, db: opened.store.db, ctx, vault, machineKeys,
    close: () => { vault.dispose(); opened.store.close(); },
    now: () => clock,
    advance: (ms: number) => { clock += ms; },
    /** A caller whose password was confirmed `agoMs` ago (default: just now). */
    caller: (agoMs = 0, bindingId = 'session-1'): VaultCaller => ({ actor: OWNER, stepUp: { kind: 'step-up', bindingId, verifiedAt: clock - agoMs } }),
    /** The audit rows appended so far, oldest first. */
    outbox: () => opened.store.db.prepare('SELECT event, actor_kind, actor_id, payload_json FROM audit_outbox ORDER BY id').all() as unknown as Array<{ event: string; actor_kind: string; actor_id: string | null; payload_json: string }>,
  };
}

export type VaultFixture = ReturnType<typeof openVaultFixture>;
