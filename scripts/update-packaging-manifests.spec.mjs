import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSums, resolveRelease, updateManifests } from './update-packaging-manifests.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = 'ab'.repeat(32);
const sums = `${'11'.repeat(32)}  DUDE-DevTools-Hub-Setup-2.0.7.exe\n${sha}  DUDE-DevTools-Setup-2.0.7.exe\n`;

test('SHA256SUMS lines resolve to a version and a lowercase hash', () => {
  assert.equal(parseSums(sums).size, 2);
  assert.deepEqual(resolveRelease({ sumsText: sums }), { version: '2.0.7', sha256: sha });
  assert.throws(() => resolveRelease({ version: '2.0.8', sumsText: sums }), /No line/);
  assert.throws(() => resolveRelease({ version: 'v2', sha256: sha }), /--version/);
  assert.throws(() => resolveRelease({ version: '2.0.7', sha256: 'zz' }), /--sha256/);
});

test('the Scoop manifest and WinGet set are rewritten for a new version, deterministically', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'packaging-'));
  try {
    fs.cpSync(path.join(repo, 'packaging'), path.join(root, 'packaging'), { recursive: true });
    const release = { version: '2.0.7', sha256: sha };
    updateManifests(root, release);
    const snapshot = () => fs.readdirSync(path.join(root, 'packaging'), { recursive: true }).sort().map((f) => [f, fs.statSync(path.join(root, 'packaging', f)).isFile() ? fs.readFileSync(path.join(root, 'packaging', f), 'utf8') : '']);
    const first = snapshot();
    updateManifests(root, release);
    assert.deepEqual(snapshot(), first);

    const scoop = JSON.parse(fs.readFileSync(path.join(root, 'packaging/scoop/dude-devtools.json'), 'utf8'));
    assert.equal(scoop.version, '2.0.7');
    assert.equal(scoop.hash, sha);
    assert.equal(scoop.url, 'https://github.com/arahman200165/DUDE-DevTools/releases/download/v2.0.7/DUDE-DevTools-Setup-2.0.7.exe');

    const base = path.join(root, 'packaging/winget/manifests/a/arahman200165/DUDE-DevTools');
    assert.deepEqual(fs.readdirSync(base), ['2.0.7']);
    const installer = fs.readFileSync(path.join(base, '2.0.7/arahman200165.DUDE-DevTools.installer.yaml'), 'utf8');
    assert.match(installer, /PackageVersion: 2\.0\.7\n/);
    assert.match(installer, new RegExp(`InstallerSha256: ${sha.toUpperCase()}\\n`));
    assert.match(installer, /InstallerUrl: .*\/v2\.0\.7\/DUDE-DevTools-Setup-2\.0\.7\.exe\n/);
    assert.match(fs.readFileSync(path.join(base, '2.0.7/arahman200165.DUDE-DevTools.locale.en-US.yaml'), 'utf8'), /releases\/tag\/v2\.0\.7\n/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
