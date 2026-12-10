#!/usr/bin/env node
// Writes CHANGELOG.md from every `Milestone N: <text>` commit on HEAD, newest first, grouped by
// month (PD-214). It depends on git history, so it is deliberately not part of
// check:generated or lint; regenerate it by hand with `npm run changelog`.
//
//   node scripts/generate-changelog.mjs [--check]
//
// `--check` exits 1 when CHANGELOG.md would change.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseMilestoneCommits, REPOSITORY } from './generate-release-notes.mjs';

const root = path.resolve(import.meta.dirname, '..');
const file = path.join(root, 'CHANGELOG.md');

export function renderChangelog(entries) {
  const lines = [
    '# Changelog',
    '',
    'This file is generated from the project\'s milestone history (every `Milestone N:` commit on `master`), newest first. Do not edit it by hand: run `npm run changelog` to regenerate it (it is refreshed manually, not on every commit).',
    '',
    `Release downloads and notes: [GitHub Releases](https://github.com/${REPOSITORY}/releases). Design and delivery detail for each phase: [docs/history/DELIVERY_HISTORY.md](docs/history/DELIVERY_HISTORY.md).`,
  ];
  let month = '';
  for (const entry of entries) {
    const entryMonth = entry.date.slice(0, 7);
    if (entryMonth !== month) {
      month = entryMonth;
      lines.push('', `## ${month}`, '');
    }
    lines.push(`- **Milestone ${entry.number}** — ${entry.text} (${entry.date})`);
  }
  return `${lines.map(line => line.trimEnd()).join('\n')}\n`;
}

function main() {
  const output = execFileSync('git', ['log', '--format=%H%x09%ad%x09%s', '--date=short'], {
    cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  }).trim();
  const body = renderChangelog(parseMilestoneCommits(output.split(/\r?\n/)));
  if (process.argv.includes('--check')) {
    const current = existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
    if (current !== body) {
      console.error('CHANGELOG.md is out of date. Run `npm run changelog`.');
      process.exit(1);
    }
    console.log('CHANGELOG.md is up to date.');
    return;
  }
  writeFileSync(file, body);
  console.log(`Wrote CHANGELOG.md (${body.split('\n').filter(line => line.startsWith('- **')).length} milestones).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
