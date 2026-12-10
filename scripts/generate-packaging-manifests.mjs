#!/usr/bin/env node
/**
 * Generates the Scoop manifest and the WinGet manifest set for one release from the templates under
 * packaging/ (PD-214, Track F4). The templates carry the placeholder version 0.0.0 and are never edited
 * per release: the `publish` job in ci.yml runs this script and attaches its output to the draft release,
 * and .github/workflows/winget.yml submits the attached WinGet files when the release is published.
 *
 *   node scripts/generate-packaging-manifests.mjs --sums SHA256SUMS.txt [--version 2.0.1234] --out <dir>
 *   node scripts/generate-packaging-manifests.mjs --version 2.0.1234 --sha256 <hex> --out <dir>
 *
 * `--sums` reads the release's SHA256SUMS.txt ("<hex>  <file>" per line) and takes the hash of
 * DUDE-DevTools-Setup-<version>.exe; without `--version` the version comes from that file name.
 * `--out` receives dude-devtools.json and the three arahman200165.DUDE-DevTools*.yaml files, flat, so
 * each can be a release asset. `--root <dir>` reads the templates from another checkout (used by the spec).
 * Output is deterministic; no dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = 'https://github.com/arahman200165/DUDE-DevTools';
const SETUP_RE = /^DUDE-DevTools-Setup-(\d+\.\d+\.\d+)\.exe$/;
const WINGET_DIR = ['packaging', 'winget'];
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

/** Writes the manifests for `release` into `outDir`, reading the templates under `root`. Returns the paths written. */
export function generateManifests(root, outDir, release) {
  fs.mkdirSync(outDir, { recursive: true });
  const scoopOut = path.join(outDir, SCOOP_FILE.at(-1));
  fs.writeFileSync(scoopOut, updateScoop(fs.readFileSync(path.join(root, ...SCOOP_FILE), 'utf8'), release));
  const written = [scoopOut];

  const templates = path.join(root, ...WINGET_DIR);
  const files = fs.readdirSync(templates).filter((f) => f.endsWith('.yaml')).sort();
  if (files.length !== 3) throw new Error(`Expected the three WinGet templates in ${templates}, found ${files.length}.`);
  for (const file of files) {
    const out = path.join(outDir, file);
    fs.writeFileSync(out, updateWingetYaml(fs.readFileSync(path.join(templates, file), 'utf8'), release));
    written.push(out);
  }
  // A template field the rewrite missed would ship the placeholder version or the all-zero hash.
  for (const file of written) {
    if (/\b0\.0\.0\b|0{64}/i.test(fs.readFileSync(file, 'utf8'))) throw new Error(`${path.basename(file)} still holds a template placeholder.`);
  }
  return written;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!['--version', '--sha256', '--sums', '--root', '--out'].includes(key) || argv[i + 1] === undefined) throw new Error(`Unknown or incomplete argument: ${key}`);
    args[key.slice(2)] = argv[i + 1];
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = path.resolve(args.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  if (!args.out || (!args.sums && !(args.version && args.sha256))) throw new Error('Usage: (--sums <SHA256SUMS.txt> [--version <v>] | --version <v> --sha256 <hex>) --out <dir>');
  const sumsText = args.sums ? fs.readFileSync(args.sums, 'utf8') : undefined;
  const release = resolveRelease({ version: args.version, sha256: args.sha256, sumsText });
  for (const file of generateManifests(root, path.resolve(args.out), release)) console.log(`wrote ${file}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
