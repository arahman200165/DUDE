import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateManifests, parseSums, resolveRelease } from './generate-packaging-manifests.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = 'ab'.repeat(32);
const sums = `${'11'.repeat(32)}  DUDE-DevTools-Hub-Setup-2.0.7.exe\n${sha}  DUDE-DevTools-Setup-2.0.7.exe\n`;
const templates = () => fs.readdirSync(path.join(repo, 'packaging'), { recursive: true }).sort().map((f) => [f, fs.statSync(path.join(repo, 'packaging', f)).isFile() ? fs.readFileSync(path.join(repo, 'packaging', f), 'utf8') : '']);

test('SHA256SUMS lines resolve to a version and a lowercase hash', () => {
  assert.equal(parseSums(sums).size, 2);
  assert.deepEqual(resolveRelease({ sumsText: sums }), { version: '2.0.7', sha256: sha });
  assert.throws(() => resolveRelease({ version: '2.0.8', sumsText: sums }), /No line/);
  assert.throws(() => resolveRelease({ version: 'v2', sha256: sha }), /--version/);
  assert.throws(() => resolveRelease({ version: '2.0.7', sha256: 'zz' }), /--sha256/);
});

test('the Scoop manifest and WinGet set are generated for a release, deterministically, without touching the templates', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'packaging-'));
  try {
    const before = templates();
    const release = { version: '2.0.7', sha256: sha };
    generateManifests(repo, out, release);
    const snapshot = () => fs.readdirSync(out).sort().map((f) => [f, fs.readFileSync(path.join(out, f), 'utf8')]);
    const first = snapshot();
    generateManifests(repo, out, release);
    assert.deepEqual(snapshot(), first);
    assert.deepEqual(templates(), before);
    assert.deepEqual(first.map(([f]) => f), [
      'arahman200165.DUDE-DevTools.installer.yaml',
      'arahman200165.DUDE-DevTools.locale.en-US.yaml',
      'arahman200165.DUDE-DevTools.yaml',
      'dude-devtools.json',
    ]);

    const scoop = JSON.parse(fs.readFileSync(path.join(out, 'dude-devtools.json'), 'utf8'));
    assert.equal(scoop.version, '2.0.7');
    assert.equal(scoop.hash, sha);
    assert.equal(scoop.url, 'https://github.com/arahman200165/DUDE-DevTools/releases/download/v2.0.7/DUDE-DevTools-Setup-2.0.7.exe');

    const installer = fs.readFileSync(path.join(out, 'arahman200165.DUDE-DevTools.installer.yaml'), 'utf8');
    assert.match(installer, /PackageVersion: 2\.0\.7\n/);
    assert.match(installer, new RegExp(`InstallerSha256: ${sha.toUpperCase()}\\n`));
    assert.match(installer, /InstallerUrl: .*\/v2\.0\.7\/DUDE-DevTools-Setup-2\.0\.7\.exe\n/);
    assert.match(fs.readFileSync(path.join(out, 'arahman200165.DUDE-DevTools.locale.en-US.yaml'), 'utf8'), /releases\/tag\/v2\.0\.7\n/);
    assert.match(fs.readFileSync(path.join(out, 'arahman200165.DUDE-DevTools.yaml'), 'utf8'), /PackageVersion: 2\.0\.7\n/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('the templates carry only the placeholder release', () => {
  for (const [file, text] of templates()) {
    if (!text || !/\.(ya?ml|json)$/.test(file)) continue;
    assert.doesNotMatch(text, /\b2\.0\.\d+\b/, `${file} names a real release; the templates must stay at 0.0.0`);
  }
});
