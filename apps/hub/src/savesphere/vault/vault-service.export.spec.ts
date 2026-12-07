import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryMachineKeys, openVaultFixture, OWNER } from './vault-fixture.js';
import type { VaultFixture } from './vault-fixture.js';
import { VaultError } from './vault-types.js';
import type { VaultErrorCode } from './vault-types.js';

/** The two vault service methods the complete export uses (Milestone 885, PD-178): the precondition and the one-at-a-time decrypting read. */
const open: VaultFixture[] = [];
const fixture = (options: Parameters<typeof openVaultFixture>[0] = {}): VaultFixture => {
  const f = openVaultFixture({ machineKeys: memoryMachineKeys(), ...options });
  open.push(f);
  return f;
};
afterEach(() => { while (open.length > 0) { const f = open.pop()!; try { f.close(); } catch { /* closed */ } rmSync(f.root, { recursive: true, force: true }); } });

const code = (fn: () => unknown): VaultErrorCode | 'no-throw' => {
  try { fn(); } catch (error) { if (error instanceof VaultError) return error.code; throw error; }
  return 'no-throw';
};

function populated(): { fx: VaultFixture; ids: string[] } {
  const fx = fixture();
  fx.vault.create(fx.caller());
  const a = fx.vault.createItem(OWNER, { type: 'credential', title: 'Bank', fields: { username: 'me', password: 'pw-1', url: '', notes: '' } });
  fx.advance(1000);
  const b = fx.vault.createItem(OWNER, { type: 'secure-note', title: 'Note', fields: { body: 'secret body' } });
  fx.advance(1000);
  const c = fx.vault.createItem(OWNER, { type: 'secure-note', title: 'Gone', fields: { body: 'trashed body' } });
  fx.vault.trashItem(OWNER, c.id);
  return { fx, ids: [a.id, b.id, c.id] };
}

describe('vault export read', () => {
  it('hands over every item, live and trashed, decrypted, oldest first, one at a time', () => {
    const { fx, ids } = populated();
    expect(fx.vault.checkExportAllowed(fx.caller())).toEqual({ items: 3 });
    const seen: Array<{ id: string; title: string; fields: Record<string, unknown>; trashedAt: string | null }> = [];
    const result = fx.vault.readAllForExport(fx.caller(), (item) => { seen.push({ id: item.id, title: item.title, fields: item.fields, trashedAt: item.trashedAt }); });
    expect(result).toEqual({ items: 3 });
    expect(seen.map((s) => s.id)).toEqual(ids);
    expect(seen[0]).toMatchObject({ title: 'Bank', fields: { password: 'pw-1' }, trashedAt: null });
    expect(seen[2]).toMatchObject({ title: 'Gone', fields: { body: 'trashed body' } });
    expect(seen[2]!.trashedAt).not.toBeNull();
  });

  it('needs step-up first, then an unlocked vault, then a vault: each refusal reads nothing and visits nothing', () => {
    const { fx } = populated();
    let visited = 0;
    const visit = (): void => { visited += 1; };
    expect(code(() => fx.vault.readAllForExport({ actor: OWNER }, visit))).toBe('step-up-required');
    expect(code(() => fx.vault.checkExportAllowed({ actor: OWNER }))).toBe('step-up-required');
    // A stale proof is no proof.
    expect(code(() => fx.vault.readAllForExport(fx.caller(60 * 60_000), visit))).toBe('step-up-required');
    fx.vault.lock(OWNER);
    expect(code(() => fx.vault.readAllForExport(fx.caller(), visit))).toBe('locked');
    expect(code(() => fx.vault.checkExportAllowed(fx.caller()))).toBe('locked');
    const none = fixture();
    expect(code(() => none.vault.checkExportAllowed(none.caller()))).toBe('no-vault');
    expect(code(() => none.vault.readAllForExport(none.caller(), visit))).toBe('no-vault');
    expect(visited).toBe(0);
  });

  it('audits nothing itself (the export service records the export) and counts as use, so an export keeps the vault open', () => {
    const { fx } = populated();
    const before = fx.outbox().length;
    fx.advance(4 * 60_000);
    fx.vault.readAllForExport(fx.caller(), () => undefined);
    expect(fx.outbox().length).toBe(before);
    fx.advance(4 * 60_000);
    expect(fx.vault.isUnlocked()).toBe(true);
  });

  it('refuses an item that cannot be decrypted instead of skipping it', () => {
    const { fx, ids } = populated();
    fx.db.prepare('UPDATE vault_items SET ciphertext = ? WHERE id = ?').run(new Uint8Array(40), ids[1]!);
    const seen: string[] = [];
    expect(code(() => fx.vault.readAllForExport(fx.caller(), (item) => { seen.push(item.id); }))).toBe('invalid');
    // Items before the damaged one were handed over, so a caller that seals as it goes must discard its output on this error.
    expect(seen).toEqual([ids[0]]);
  });

  it('an empty vault exports zero items', () => {
    const fx = fixture();
    fx.vault.create(fx.caller());
    expect(fx.vault.checkExportAllowed(fx.caller())).toEqual({ items: 0 });
    expect(fx.vault.readAllForExport(fx.caller(), () => { throw new Error('nothing to visit'); })).toEqual({ items: 0 });
  });
});
