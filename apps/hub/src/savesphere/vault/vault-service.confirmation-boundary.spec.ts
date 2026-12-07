import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { STEP_UP_WINDOW_MS } from '../../auth/sessions.js';
import { CONFIRMATION_TTL_MS } from '../../security/confirmation-store.js';
import { openVaultFixture, OWNER } from './vault-fixture.js';
import type { VaultFixture } from './vault-fixture.js';
import { VAULT_DESTROY_ACTION, VAULT_DESTROY_CONSEQUENCE_CLASS, VaultError } from './vault-types.js';
import type { VaultCaller, VaultErrorCode } from './vault-types.js';

/**
 * Destructive-Action Contract for the SaveSphere vault (Milestone 882, PD-175, PD-176): destroying the vault, rotating its key and opening it. Destroy is two-step
 * (`previewDestroy` changes and audits nothing and issues a single-use 60-second token bound to the session and to the exact contents; `applyDestroy` needs
 * step-up and that token); rotate and unlock need step-up on every call and never run from a lapsed or missing proof. Consequence class of destroy:
 * database-write and filesystem-write. Every refusal below leaves the rows, the keys and the audit log exactly as they were.
 */
const open: VaultFixture[] = [];
afterEach(() => {
  while (open.length > 0) {
    const f = open.pop()!;
    try { f.close(); } catch { /* closed */ }
    rmSync(f.root, { recursive: true, force: true });
  }
});

const code = (fn: () => unknown): VaultErrorCode | 'no-throw' => {
  try { fn(); } catch (error) { if (error instanceof VaultError) return error.code; throw error; }
  return 'no-throw';
};

function world(): { f: VaultFixture; recoveryKey: string; ids: string[] } {
  const f = openVaultFixture();
  open.push(f);
  const { recoveryKey } = f.vault.create(f.caller());
  const a = f.vault.createItem(OWNER, { type: 'credential', title: 'Bank', fields: { password: 'one' } });
  const b = f.vault.createItem(OWNER, { type: 'secure-note', title: 'Note', fields: { body: 'two' } });
  f.vault.updateItem(OWNER, a.id, { fields: { password: 'three' } });
  return { f, recoveryKey, ids: [a.id, b.id] };
}

const table = (f: VaultFixture, name: string): string => JSON.stringify(f.db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all());
/** Everything a destroy, rotate or unlock could change: every vault row, the key store and the audit outbox. */
const state = (f: VaultFixture): string => JSON.stringify([
  table(f, 'vault_header'), table(f, 'vault_primary_wrap'), table(f, 'vault_items'), table(f, 'vault_revisions'), table(f, 'audit_outbox'),
  f.machineKeys.bytes() === null ? null : [...f.machineKeys.bytes()!], f.vault.isUnlocked(),
]);
const caller = (f: VaultFixture, over: Partial<VaultCaller['stepUp'] & object> | 'none' = {}): VaultCaller =>
  over === 'none' ? { actor: OWNER } : { actor: OWNER, stepUp: { kind: 'step-up', bindingId: 'session-1', verifiedAt: f.now(), ...over } };

describe('vault destroy confirmation boundary', () => {
  it('is tagged database-write and filesystem-write, and the preview changes and audits nothing', () => {
    const { f } = world();
    expect(VAULT_DESTROY_ACTION).toBe('savesphere.vault-destroy');
    expect([...VAULT_DESTROY_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write']);
    const before = state(f);
    const preview = f.vault.previewDestroy(f.caller());
    expect(preview.consequenceClass).toEqual(['database-write', 'filesystem-write']);
    expect(preview.confirmToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(preview.expiresAt)).toBe(f.now() + CONFIRMATION_TTL_MS);
    expect(preview).toMatchObject({ items: 2, trashed: 0, revisions: 1 });
    expect(state(f)).toBe(before);
  });

  it('nothing is destroyed without a preview: no token, a made-up token and a token for nothing destroy nothing', () => {
    const { f } = world();
    const before = state(f);
    for (const token of ['', 'q'.repeat(43), 'not a token']) expect(code(() => f.vault.applyDestroy(f.caller(), token))).toBe('confirmation-required');
    expect(state(f)).toBe(before);
  });

  it('needs step-up on both steps: no proof, a lapsed proof and a proof from the future are refused with nothing changed', () => {
    const { f } = world();
    const token = f.vault.previewDestroy(f.caller()).confirmToken;
    const before = state(f);
    for (const c of [caller(f, 'none'), caller(f, { verifiedAt: f.now() - STEP_UP_WINDOW_MS }), caller(f, { verifiedAt: f.now() + 60_000 }), caller(f, { bindingId: '' }), caller(f, { kind: 'bogus' as never })]) {
      expect(code(() => f.vault.previewDestroy(c))).toBe('step-up-required');
      expect(code(() => f.vault.applyDestroy(c, token))).toBe('step-up-required');
    }
    expect(state(f)).toBe(before);
    // The refusals did not spend the token: it still works with a good proof.
    expect(f.vault.applyDestroy(f.caller(), token)).toEqual({ items: 2, revisions: 1 });
  });

  it('applies only with the token: single use, 60 seconds, and a failed attempt spends it', () => {
    const { f } = world();
    const stale = f.vault.previewDestroy(f.caller()).confirmToken;
    f.advance(CONFIRMATION_TTL_MS + 1);
    f.vault.lock(OWNER);
    f.vault.unlock(f.caller());
    expect(code(() => f.vault.applyDestroy(f.caller(), stale))).toBe('confirmation-required');
    expect(f.vault.status().items).toBe(2);
    // The happy path, then replay.
    const good = f.vault.previewDestroy(f.caller()).confirmToken;
    expect(f.vault.applyDestroy(f.caller(), good)).toEqual({ items: 2, revisions: 1 });
    expect(code(() => f.vault.applyDestroy(f.caller(), good))).toBe('no-vault');
    // A token spent by a refused attempt is gone.
    f.vault.create(f.caller());
    const token = f.vault.previewDestroy(f.caller()).confirmToken;
    expect(code(() => f.vault.applyDestroy(f.caller(), 'x'.repeat(43)))).toBe('confirmation-required');
    expect(code(() => f.vault.applyDestroy(f.caller(), token))).toBe('no-throw');
  });

  it('a token is bound to the exact contents: any edit, trash, restore or rotation since the preview makes it a different plan', () => {
    const { f, ids } = world();
    const check = (change: () => void): void => {
      const token = f.vault.previewDestroy(f.caller()).confirmToken;
      change();
      const before = state(f);
      expect(code(() => f.vault.applyDestroy(f.caller(), token))).toBe('stale-plan');
      expect(state(f)).toBe(before);
      expect(f.vault.status().state).toBe('unlocked');
    };
    check(() => { f.vault.updateItem(OWNER, ids[0]!, { title: 'Bank 2' }); });
    check(() => { f.vault.createItem(OWNER, { type: 'secure-note', title: 'Third', fields: { body: 'x' } }); });
    check(() => { f.vault.trashItem(OWNER, ids[1]!); });
    check(() => { f.vault.restoreItem(OWNER, ids[1]!); });
    check(() => { f.vault.rotate(f.caller()); });
    expect(f.vault.status().items).toBe(3);
  });

  it('a token is bound to the session that previewed it', () => {
    const { f } = world();
    const token = f.vault.previewDestroy(f.caller(0, 'session-A')).confirmToken;
    const before = state(f);
    expect(code(() => f.vault.applyDestroy(f.caller(0, 'session-B'), token))).toBe('confirmation-required');
    expect(state(f)).toBe(before);
    // It was spent by the foreign attempt.
    expect(code(() => f.vault.applyDestroy(f.caller(0, 'session-A'), token))).toBe('confirmation-required');
    expect(f.vault.status().items).toBe(2);
  });

  it('can be previewed and destroyed while the vault is locked or recovery-required (the way out when the recovery key is lost)', () => {
    const { f } = world();
    f.vault.lock(OWNER);
    f.machineKeys.clear();
    expect(f.vault.status().state).toBe('recovery-required');
    const preview = f.vault.previewDestroy(f.caller());
    expect(preview.state).toBe('recovery-required');
    expect(f.vault.applyDestroy(f.caller(), preview.confirmToken)).toEqual({ items: 2, revisions: 1 });
    expect(f.vault.status().state).toBe('none');
  });

  it('writes exactly one vault-destroyed audit row with counts only', () => {
    const { f } = world();
    const token = f.vault.previewDestroy(f.caller()).confirmToken;
    f.vault.applyDestroy(f.caller(), token);
    const rows = f.outbox().filter((r) => r.event === 'savesphere.vault-destroyed');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_kind).toBe('owner');
    expect(JSON.parse(rows[0]!.payload_json)).toEqual({ items: 2, revisions: 1 });
    expect(f.outbox().some((r) => r.event === 'savesphere.vault-created')).toBe(true);
  });
});

describe('vault rotate and unlock confirmation boundary', () => {
  it('rotate needs step-up and an unlocked vault: a missing, lapsed or foreign proof and a locked vault change nothing', () => {
    const { f } = world();
    const before = state(f);
    for (const c of [caller(f, 'none'), caller(f, { verifiedAt: f.now() - STEP_UP_WINDOW_MS - 1 }), caller(f, { verifiedAt: Number.NaN })]) {
      expect(code(() => f.vault.rotate(c))).toBe('step-up-required');
    }
    expect(state(f)).toBe(before);
    f.vault.lock(OWNER);
    const locked = state(f);
    expect(code(() => f.vault.rotate(f.caller()))).toBe('locked');
    expect(state(f)).toBe(locked);
  });

  it('a rotate that fails halfway (an unreadable item) rolls everything back: old key, old rows, old recovery key', () => {
    const { f, recoveryKey, ids } = world();
    f.db.prepare('UPDATE vault_items SET ciphertext = randomblob(length(ciphertext)) WHERE id = ?').run(ids[1]!);
    const before = state(f);
    expect(() => f.vault.rotate(f.caller())).toThrow();
    expect(state(f)).toBe(before);
    expect(f.vault.getItem(OWNER, ids[0]!).fields.password).toBe('three');
    f.vault.lock(OWNER);
    f.machineKeys.clear();
    expect(f.vault.unlockWithRecovery(f.caller(), recoveryKey).state).toBe('unlocked');
  });

  it('unlock and unlockWithRecovery need step-up on every call, even right after the vault was open', () => {
    const { f, recoveryKey } = world();
    f.vault.lock(OWNER);
    const before = state(f);
    for (const c of [caller(f, 'none'), caller(f, { verifiedAt: f.now() - STEP_UP_WINDOW_MS })]) {
      expect(code(() => f.vault.unlock(c))).toBe('step-up-required');
      expect(code(() => f.vault.unlockWithRecovery(c, recoveryKey))).toBe('step-up-required');
    }
    expect(state(f)).toBe(before);
    expect(f.vault.isUnlocked()).toBe(false);
    f.advance(STEP_UP_WINDOW_MS + 1);
    expect(code(() => f.vault.unlock(caller(f, { verifiedAt: f.now() - STEP_UP_WINDOW_MS - 1 })))).toBe('step-up-required');
    expect(f.vault.unlock(f.caller()).state).toBe('unlocked');
  });

  it('no operation that is not step-up gated can open a locked vault, and a step-up proof never makes the idle lock lapse', () => {
    const { f, ids } = world();
    f.vault.lock(OWNER);
    for (const run of [() => f.vault.getItem(OWNER, ids[0]!), () => f.vault.listItems(), () => f.vault.search('bank'), () => f.vault.copySecret(OWNER, ids[0]!, 'password'), () => f.vault.createItem(OWNER, { type: 'secure-note', title: 'x', fields: {} }), () => f.vault.updateItem(OWNER, ids[0]!, { title: 'y' }), () => f.vault.trashItem(OWNER, ids[0]!)]) {
      expect(code(run)).toBe('locked');
    }
    expect(f.vault.isUnlocked()).toBe(false);
  });
});
