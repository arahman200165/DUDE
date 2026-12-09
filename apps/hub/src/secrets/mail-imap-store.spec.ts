import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempRoot } from '../backup/backup-fixture.js';
import { IMAP_MAIL_PURPOSE, createImapMailSecrets } from './mail-imap-store.js';
import { createSecretStore } from './secret-store.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function open() {
  const root = tempRoot('mail-imap');
  roots.push(root);
  const secretsDir = path.join(root, 'config', 'secrets');
  mkdirSync(secretsDir, { recursive: true });
  const store = createSecretStore({ secretsDir, platform: 'linux' });
  return { secretsDir, store, secrets: createImapMailSecrets(store) };
}

const PASSWORD = 'abcd efgh ijkl mnop-NOT-REAL';

describe('the IMAP connector secret adapter (Milestone 909)', () => {
  it('keeps every connection password in ONE secret purpose, as one protected map, and deletes the purpose with the last password', () => {
    const { secretsDir, secrets, store } = open();
    expect(secrets.getPassword('c1')).toBeNull();
    expect(secrets.has('c1')).toBe(false);
    secrets.putPassword('c1', PASSWORD);
    secrets.putPassword('c2', `${PASSWORD}-2`);
    expect(secrets.getPassword('c1')).toBe(PASSWORD);
    expect(secrets.has('c2')).toBe(true);
    expect(store.status()[IMAP_MAIL_PURPOSE].present).toBe(true);
    expect(readdirSync(secretsDir).filter((f) => f.includes('imap'))).toHaveLength(1);
    expect(secrets.deletePassword('c1')).toBe(true);
    expect(secrets.deletePassword('c1')).toBe(false);
    expect(secrets.deletePassword('c2')).toBe(true);
    expect(store.status()[IMAP_MAIL_PURPOSE].present).toBe(false);
  });

  it('replaces a password, allows spaces and non-ASCII, and refuses an empty, over-long or control-character one', () => {
    const { secrets } = open();
    secrets.putPassword('c1', PASSWORD);
    secrets.putPassword('c1', 'pässwörd with spaces');
    expect(secrets.getPassword('c1')).toBe('pässwörd with spaces');
    for (const bad of ['', 'new\nline', 'tab\there', 'a'.repeat(513)]) expect(() => secrets.putPassword('c1', bad)).toThrow(/not valid/);
    expect(secrets.getPassword('c1')).toBe('pässwörd with spaces');
  });

  it('reports a corrupt map with a value-free error and never stores the password under a readable name', () => {
    const { secretsDir, secrets, store } = open();
    store.put(IMAP_MAIL_PURPOSE, JSON.stringify({ v: 2, secrets: {} }));
    expect(() => secrets.getPassword('c1')).toThrow(/unreadable or corrupt/);
    store.put(IMAP_MAIL_PURPOSE, '{"v":1,"secrets":{"c1":7}}');
    let message = '';
    try { secrets.getPassword('c1'); } catch (error) { message = (error as Error).message; }
    expect(message).not.toContain('7');
    store.delete(IMAP_MAIL_PURPOSE);
    secrets.putPassword('c1', PASSWORD);
    const files = readdirSync(secretsDir);
    expect(files.join(' ')).not.toContain(PASSWORD);
    expect(readFileSync(path.join(secretsDir, files[0]!)).toString('utf8')).not.toBe('');
  });
});
