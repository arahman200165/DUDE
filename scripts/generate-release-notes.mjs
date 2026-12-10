#!/usr/bin/env node
// Generates the human-readable body of a GitHub release from the `Milestone N: <text>` commits
// since the previous release (PD-214). Used by the `publish` job in .github/workflows/ci.yml.
//
//   node scripts/generate-release-notes.mjs --version <v> [--since <ref>] [--out <file>]
//
// The previous release point is `--since`, else the newest `v*` tag reachable from HEAD (a tag
// on HEAD itself is skipped, so a rerun still lists the commits of that release), else the last
// 30 commits. The rendering is pure and deterministic given its inputs.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const REPOSITORY = 'arahman200165/DUDE-DevTools';
export const SITE_URL = 'https://dudetools.top';
export const MAX_ENTRIES = 60;
export const FALLBACK_COMMIT_COUNT = 30;

const MILESTONE = /^Milestone (\d+): (.+)$/;

/** Parses `<sha>\t<date>\t<subject>` lines (the date may be empty) into milestone entries, in input order. */
export function parseMilestoneCommits(lines) {
  const entries = [];
  for (const line of lines) {
    const [sha = '', date = '', ...rest] = line.split('\t');
    const match = MILESTONE.exec(rest.join('\t').trim());
    if (match) entries.push({ sha, date, number: Number(match[1]), text: match[2].trim() });
  }
  return entries;
}

/** Renders the release body. `milestones` is newest first; at most `cap` are listed. */
export function renderReleaseNotes({ version, milestones, cap = MAX_ENTRIES }) {
  const setup = `DUDE-DevTools-Setup-${version}.exe`;
  const shown = milestones.slice(0, cap);
  const hidden = milestones.length - shown.length;
  const news = shown.length === 0
    ? ['No milestone commits since the previous release.']
    : shown.map(entry => `- **M${entry.number}** ${entry.text}`);
  if (hidden > 0) news.push(`- ...and ${hidden} more. See the [full changelog](https://github.com/${REPOSITORY}/blob/master/CHANGELOG.md).`);

  return [
    `# DUDE-DevTools ${version}`,
    '',
    '> **Alpha / early access.** This Windows build is not code-signed yet, and your data stays on your machine: nothing is sent anywhere unless you set up your own Hub.',
    '',
    "## What's new",
    '',
    ...news,
    '',
    '## Install on Windows',
    '',
    `1. Download \`${setup}\` from the assets below and run it.`,
    '2. The installer is not code-signed yet, so Windows SmartScreen may show "Windows protected your PC". Choose **More info**, then **Run anyway**.',
    '',
    'Or install from a package manager:',
    '',
    '```powershell',
    `scoop install https://raw.githubusercontent.com/${REPOSITORY}/master/packaging/scoop/dude-devtools.json`,
    'winget install arahman200165.DUDE-DevTools',
    '```',
    '',
    'The `winget` command works once the WinGet package has been accepted.',
    '',
    '## Use it in the browser',
    '',
    `No install needed: open ${SITE_URL}. The web app works offline once loaded.`,
    '',
    '## Optional components',
    '',
    '- **Hub** (self-hosted sync and storage): `DUDE-DevTools-Hub-Setup.exe`.',
    `- **Android preview** (sideload; preview quality): \`DUDE-DevTools-Preview-${version}.apk\`.`,
    '',
    '## Verify your download',
    '',
    'Compare the hash of the file you downloaded with the matching line in `SHA256SUMS.txt`:',
    '',
    '```powershell',
    `Get-FileHash .\\${setup} -Algorithm SHA256`,
    '```',
    '',
    `Full history: [CHANGELOG.md](https://github.com/${REPOSITORY}/blob/master/CHANGELOG.md).`,
    '',
  ].join('\n');
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
}

function tryGit(args) {
  try { return git(args); } catch { return ''; }
}

/** The newest `v*` tag before HEAD, or '' when the repository has none. */
export function previousReleaseRef() {
  const tag = tryGit(['describe', '--tags', '--abbrev=0', '--match', 'v*', 'HEAD']);
  if (!tag) return '';
  // A tag on HEAD itself is this release (a rerun after publication): look one commit back.
  if (tryGit(['rev-list', '-n', '1', tag]) === tryGit(['rev-parse', 'HEAD'])) {
    return tryGit(['describe', '--tags', '--abbrev=0', '--match', 'v*', 'HEAD^']);
  }
  return tag;
}

export function collectCommits(since) {
  const ref = since ?? previousReleaseRef();
  const range = ref ? [`${ref}..HEAD`] : [`-${FALLBACK_COMMIT_COUNT}`];
  const output = git(['log', '--format=%H%x09%ad%x09%s', '--date=short', ...range]);
  return output ? output.split(/\r?\n/) : [];
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!['--version', '--since', '--out'].includes(flag) || argv[i + 1] === undefined) {
      throw new Error(`Usage: node scripts/generate-release-notes.mjs --version <v> [--since <ref>] [--out <file>] (got ${flag})`);
    }
    options[flag.slice(2)] = argv[(i += 1)];
  }
  if (!options.version) throw new Error('--version is required.');
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const milestones = parseMilestoneCommits(collectCommits(options.since));
  const body = renderReleaseNotes({ version: options.version, milestones });
  if (options.out) writeFileSync(options.out, body);
  else process.stdout.write(body);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
