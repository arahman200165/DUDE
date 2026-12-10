#!/usr/bin/env node
/**
 * Rewrites the Scoop manifest and the WinGet manifest set for a published release (PD-214, Track F4).
 *
 *   node scripts/update-packaging-manifests.mjs --version 2.0.1234 --sha256 <hex>
 *   node scripts/update-packaging-manifests.mjs --sums SHA256SUMS.txt [--version 2.0.1234]
 *
 * `--sums` reads the release's SHA256SUMS.txt ("<hex>  <file>" per line) and takes the hash of
 * DUDE-DevTools-Setup-<version>.exe; without `--version` the version comes from that file name.
 * The WinGet folder packaging/winget/manifests/a/arahman200165/DUDE-DevTools/<old>/ is rewritten and moved to <version>/.
 * `--root <dir>` points at another checkout (used by the spec). Output is deterministic; no dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = 'https://github.com/arahman200165/DUDE-DevTools';
const SETUP_RE = /^DUDE-DevTools-Setup-(\d+\.\d+\.\d+)\.exe$/;
const WINGET_DIR = ['packaging', 'winget', 'manifests', 'a', 'arahman200165', 'DUDE-DevTools'];
const SCOOP_FILE = ['packaging', 'scoop', 'dude-devtools.json'];

export const setupName = (version) => `DUDE-DevTools-Setup-${version}.exe`;
export const releaseAssetUrl = (version, name) => `${REPO}/releases/download/v${version}/${name}`;

/** Parses SHA256SUMS.txt text into { file -> lowercase hex }. Accepts a `*` binary marker before the name. */
export function parseSums(text) {
  const sums = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (m) sums.set(m[2], m[1].toLowerCase());
  }
  return sums;
}

/** Resolves { version, sha256 } from the CLI values and an optional sums text. Throws on anything missing or malformed. */
export function resolveRelease({ version, sha256, sumsText }) {
  if (sumsText !== undefined) {
    const sums = parseSums(sumsText);
    if (!version) {
      const found = [...sums.keys()].map((f) => SETUP_RE.exec(f)?.[1]).filter(Boolean);
      if (found.length !== 1) throw new Error(`Expected exactly one ${setupName('<version>')} line in the sums file, found ${found.length}; pass --version.`);
      version = found[0];
    }
    sha256 = sums.get(setupName(version));
    if (!sha256) throw new Error(`No line for ${setupName(version)} in the sums file.`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error(`--version must look like 2.0.1234 (got "${version ?? ''}").`);
  if (!/^[0-9a-fA-F]{64}$/.test(sha256 ?? '')) throw new Error('--sha256 must be 64 hex characters (or pass --sums).');
  return { version, sha256: sha256.toLowerCase() };
}

/** Returns the new Scoop manifest text; key order is kept and the file uses 4-space indentation like Scoop's own tools. */
export function updateScoop(text, { version, sha256 }) {
  const manifest = JSON.parse(text);
  manifest.version = version;
  manifest.url = releaseAssetUrl(version, setupName(version));
  manifest.hash = sha256;
  return `${JSON.stringify(manifest, null, 4)}\n`;
}

/** Returns the new text of one WinGet YAML file (line-oriented, so comments and formatting survive). */
export function updateWingetYaml(text, { version, sha256 }) {
  return text
    .replace(/^PackageVersion: .*$/m, `PackageVersion: ${version}`)
    .replace(/^(\s*InstallerUrl: ).*$/m, `$1${releaseAssetUrl(version, setupName(version))}`)
    .replace(/^(\s*InstallerSha256: ).*$/m, `$1${sha256.toUpperCase()}`)
    .replace(/^ReleaseNotesUrl: .*$/m, `ReleaseNotesUrl: ${REPO}/releases/tag/v${version}`);
}

function findTemplateDir(base) {
  const dirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  if (dirs.length !== 1) throw new Error(`Expected exactly one version folder under ${base}, found ${dirs.length}.`);
  return dirs[0];
}

/** Applies the update under `root`. Returns the paths written. */
export function updateManifests(root, release) {
  const written = [];
  const scoopPath = path.join(root, ...SCOOP_FILE);
  fs.writeFileSync(scoopPath, updateScoop(fs.readFileSync(scoopPath, 'utf8'), release));
  written.push(scoopPath);

  const base = path.join(root, ...WINGET_DIR);
  const oldVersion = findTemplateDir(base);
  const outDir = path.join(base, release.version);
  const staged = fs.readdirSync(path.join(base, oldVersion)).sort().map((file) => [file, updateWingetYaml(fs.readFileSync(path.join(base, oldVersion, file), 'utf8'), release)]);
  fs.mkdirSync(outDir, { recursive: true });
  for (const [file, content] of staged) {
    fs.writeFileSync(path.join(outDir, file), content);
    written.push(path.join(outDir, file));
  }
  if (oldVersion !== release.version) fs.rmSync(path.join(base, oldVersion), { recursive: true, force: true });
  return written;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!['--version', '--sha256', '--sums', '--root'].includes(key) || argv[i + 1] === undefined) throw new Error(`Unknown or incomplete argument: ${key}`);
    args[key.slice(2)] = argv[i + 1];
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = path.resolve(args.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  if (!args.sums && !(args.version && args.sha256)) throw new Error('Usage: --version <v> --sha256 <hex> | --sums <SHA256SUMS.txt> [--version <v>]');
  const sumsText = args.sums ? fs.readFileSync(args.sums, 'utf8') : undefined;
  const release = resolveRelease({ version: args.version, sha256: args.sha256, sumsText });
  for (const file of updateManifests(root, release)) console.log(`wrote ${path.relative(root, file)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
