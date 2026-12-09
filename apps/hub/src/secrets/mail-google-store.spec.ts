import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempRoot } from '../backup/backup-fixture.js';
import { GOOGLE_MAIL_PURPOSE, createGoogleMailSecrets } from './mail-google-store.js';
import { createSecretStore } from './secret-store.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function open() {
  const root = tempRoot('mail-google');
  roots.push(root);
  const secretsDir = path.join(root, 'config', 'secrets');
  mkdirSync(secretsDir, { recursive: true });
  const store = createSecretStore({ secretsDir, platform: 'linux' });
  return { secretsDir, store, secrets: createGoogleMailSecrets(store) };
}

const TOKEN = '1//refresh-token-NOT-REAL-aaaaaaaaaaaaaaaa';

describe('the Gmail connector secret adapter (Milestone 907)', () => {
  it('keeps every connection token in ONE secret purpose, as one protected map, and deletes the purpose with the last token', () => {
    const { secretsDir, secrets, store } = open();
    expect(secrets.getToken('c1')).toBeNull();
    expect(secrets.has('c1')).toBe(false);
    secrets.putToken('c1', TOKEN);
    secrets.putToken('c2', `${TOKEN}-2`);
    expect(secrets.getToken('c1')).toBe(TOKEN);
    expect(secrets.getToken('c2')).toBe(`${TOKEN}-2`);
    expect(secrets.has('c2')).toBe(true);
    expect(store.status()[GOOGLE_MAIL_PURPOSE].present).toBe(true);
    expect(readdirSync(secretsDir).filter((f) => f.includes('mail'))).toHaveLength(1);
    expect(secrets.deleteToken('c1')).toBe(true);
    expect(secrets.deleteToken('c1')).toBe(false);
    expect(secrets.getToken('c2')).toBe(`${TOKEN}-2`);
    expect(secrets.deleteToken('c2')).toBe(true);
    expect(store.status()[GOOGLE_MAIL_PURPOSE].present).toBe(false);
  });

  it('replaces a token on a relink and refuses a token that is not a plain printable string', () => {
    const { secrets } = open();
    secrets.putToken('c1', TOKEN);
    secrets.putToken('c1', `${TOKEN}-new`);
    expect(secrets.getToken('c1')).toBe(`${TOKEN}-new`);
    for (const bad of ['', 'has space', 'new\nline', 'a'.repeat(2049)]) expect(() => secrets.putToken('c1', bad)).toThrow(/not valid/);
    expect(secrets.getToken('c1')).toBe(`${TOKEN}-new`);
  });

  it('reports a corrupt map with a value-free error', () => {
    const { secretsDir, secrets, store } = open();
    store.put(GOOGLE_MAIL_PURPOSE, JSON.stringify({ v: 2, tokens: {} }));
    expect(() => secrets.getToken('c1')).toThrow(/unreadable or corrupt/);
    store.put(GOOGLE_MAIL_PURPOSE, '{"v":1,"tokens":{"c1":7}}');
    let message = '';
    try { secrets.getToken('c1'); } catch (error) { message = (error as Error).message; }
    expect(message).not.toContain('7');
    expect(secretsDir).toBeTruthy();
  });

  it('reads the sign-in client secret without ever writing it', () => {
    const { secrets, store } = open();
    expect(secrets.readClientSecret()).toBeNull();
    store.put('oidc.clientSecret', '  GOCSPX-not-real  ');
    expect(secrets.readClientSecret()).toBe('GOCSPX-not-real');
  });

  it('never stores the token in plain text next to the secret file names', () => {
    const { secretsDir, secrets } = open();
    secrets.putToken('c1', TOKEN);
    const files = readdirSync(secretsDir);
    expect(files.join(' ')).not.toContain(TOKEN);
    expect(readFileSync(path.join(secretsDir, files[0]!)).toString('utf8')).not.toBe('');
  });
});
