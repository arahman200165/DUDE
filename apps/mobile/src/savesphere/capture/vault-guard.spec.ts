import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The Android half of the capture vault-leak guard (32-SS3, Milestone 904, PD-138, PD-184, PD-200): no capture source, on the JS or the Kotlin side, can reach the vault. The Hub half is
 * `apps/hub/src/server/savesphere-capture-vault-leak.spec.ts`; the desktop Agent half is the vault-leak case of `apps/device-agent/src/savesphere/capture/capture-runtime.spec.ts`. The
 * capture queue and runner build exactly one Hub call (`POST /api/v1/savesphere/captures`) and the upload calls, so they hold no vault client, vault token, replica store or secret store.
 */
const root = path.resolve(__dirname, '../../..');
const list = (dir: string, ext: RegExp): string[] => readdirSync(path.join(root, dir), { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? (entry.name === 'build' ? [] : list(path.join(dir, entry.name), ext)) : ext.test(entry.name) && !/\.(spec|testing)\.ts$/.test(entry.name) ? [path.join(dir, entry.name)] : []));
const read = (file: string): string => readFileSync(path.join(root, file), 'utf8');

describe('the Android capture sources have no road to the vault', () => {
  it('the TypeScript capture sources and the capture screen import no vault, replica, SecureStore or logging module', () => {
    const files = [...list('src/savesphere/capture', /\.tsx?$/), 'src/screens/savesphere-capture-screen.tsx'];
    expect(files.length).toBeGreaterThan(12);
    for (const file of files) {
      const imports = read(file).split('\n').filter((line) => /^\s*(import|export)\b.*\bfrom\b/.test(line));
      expect(imports.filter((line) => /vault|replica|secure-?store|logger|logging/i.test(line)), `${file} imports a forbidden module`).toEqual([]);
    }
  });

  it('the capture Kotlin (the intake module and the dude-devtools-hub upload worker) never mentions the vault, its endpoints or its token', () => {
    const files = [...list('modules/dude-devtools-savesphere-capture/android/src/main', /\.kt$/), ...list('modules/dude-devtools-hub/android/src/main', /\.kt$/)];
    expect(files.length).toBeGreaterThan(15);
    for (const file of files) expect(/vault|\bdvt_|savesphere\/replica/i.test(read(file)), `${file} names the vault or the replica`).toBe(false);
  });

  it('the worker reaches the Hub only through the uploads and capture routes (plus the device sign-in it needs for a token)', () => {
    const paths = new Set<string>();
    for (const file of list('modules/dude-devtools-hub/android/src/main', /\.kt$/)) {
      for (const match of read(file).matchAll(/"(\/api\/v1\/[A-Za-z0-9_/$.{}-]*)"/g)) paths.add(match[1]!.replace(/\$[A-Za-z]+/g, ':id'));
    }
    const forbidden = [...paths].filter((p) => /vault|replica|sync|savesphere\/(items|export|import|search)/.test(p));
    expect(forbidden).toEqual([]);
    expect([...paths].some((p) => p === '/api/v1/savesphere/captures')).toBe(true);
  });
});
