import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempRoot } from '../backup/backup-fixture.js';
import { MICROSOFT_MAIL_PURPOSE, createMicrosoftMailSecrets } from './mail-microsoft-store.js';
import { createSecretStore } from './secret-store.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function open() {
  const root = tempRoot('mail-microsoft');
  roots.push(root);
  const secretsDir = path.join(root, 'config', 'secrets');
  mkdirSync(secretsDir, { recursive: true });
  const store = createSecretStore({ secretsDir, platform: 'linux' });
  return { secretsDir, store, secrets: createMicrosoftMailSecrets(store) };
}

const TOKEN = '0.AAAA-refresh-token-NOT-REAL.aaaaaaaaaaaaaaaa';

describe('the Microsoft Graph connector secret adapter (Milestone 908)', () => {
  it('keeps every connection token in ONE secret purpose, as one protected map, and deletes the purpose with the last token', () => {
    const { secretsDir, secrets, store } = open();
    expect(secrets.getToken('c1')).toBeNull();
    expect(secrets.has('c1')).toBe(false);
    secrets.putToken('c1', TOKEN);
    secrets.putToken('c2', `${TOKEN}-2`);
    expect(secrets.getToken('c1')).toBe(TOKEN);
    expect(secrets.has('c2')).toBe(true);
    expect(store.status()[MICROSOFT_MAIL_PURPOSE].present).toBe(true);
    expect(readdirSync(secretsDir).filter((f) => f.includes('microsoft'))).toHaveLength(1);
    expect(secrets.deleteToken('c1')).toBe(true);
    expect(secrets.deleteToken('c1')).toBe(false);
    expect(secrets.deleteToken('c2')).toBe(true);
    expect(store.status()[MICROSOFT_MAIL_PURPOSE].present).toBe(false);
  });

  it('replaces a (rotated) token and refuses one that is not a plain printable string', () => {
    const { secrets } = open();
    secrets.putToken('c1', TOKEN);
    secrets.putToken('c1', `${TOKEN}-rotated`);
    expect(secrets.getToken('c1')).toBe(`${TOKEN}-rotated`);
    for (const bad of ['', 'has space', 'new\nline', 'a'.repeat(4097)]) expect(() => secrets.putToken('c1', bad)).toThrow(/not valid/);
    expect(secrets.getToken('c1')).toBe(`${TOKEN}-rotated`);
  });

  it('reports a corrupt map with a value-free error and never stores the token under a readable name', () => {
    const { secretsDir, secrets, store } = open();
    store.put(MICROSOFT_MAIL_PURPOSE, JSON.stringify({ v: 2, tokens: {} }));
    expect(() => secrets.getToken('c1')).toThrow(/unreadable or corrupt/);
    store.put(MICROSOFT_MAIL_PURPOSE, '{"v":1,"tokens":{"c1":7}}');
    let message = '';
    try { secrets.getToken('c1'); } catch (error) { message = (error as Error).message; }
    expect(message).not.toContain('7');
    store.delete(MICROSOFT_MAIL_PURPOSE);
    secrets.putToken('c1', TOKEN);
    const files = readdirSync(secretsDir);
    expect(files.join(' ')).not.toContain(TOKEN);
    expect(readFileSync(path.join(secretsDir, files[0]!)).toString('utf8')).not.toBe('');
  });
});
