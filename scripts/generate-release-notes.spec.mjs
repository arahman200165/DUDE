import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderChangelog } from './generate-changelog.mjs';
import { parseMilestoneCommits, renderReleaseNotes } from './generate-release-notes.mjs';

const line = (n, subject, date = '2026-12-09') => `${String(n).padStart(40, '0')}\t${date}\t${subject}`;

test('only "Milestone N: text" subjects become entries, in input order', () => {
  const entries = parseMilestoneCommits([
    line(3, 'Milestone 932: contributor storefront - CONTRIBUTING'),
    line(2, 'Fix the flaky teardown'),
    line(1, 'Merge branch "x"'),
    line(0, 'Milestone 931: domain runbook'),
    line(9, 'milestone 930: lowercase is not a milestone'),
    line(8, 'Milestone 929 missing colon'),
    '',
  ]);
  assert.deepEqual(entries.map(entry => [entry.number, entry.text, entry.date]), [
    [932, 'contributor storefront - CONTRIBUTING', '2026-12-09'],
    [931, 'domain runbook', '2026-12-09'],
  ]);
});

test('the notes list at most 60 milestones and say how many more there are', () => {
  const milestones = parseMilestoneCommits(Array.from({ length: 65 }, (_, i) => line(i, `Milestone ${900 - i}: item ${i}`)));
  const notes = renderReleaseNotes({ version: '2.0.9999', milestones });
  assert.equal(notes.split('\n').filter(text => text.startsWith('- **M')).length, 60);
  assert.ok(notes.includes('- **M900** item 0'));
  assert.ok(!notes.includes('item 60'));
  assert.match(notes, /\.\.\.and 5 more/);
  assert.ok(!/and \d+ more/.test(renderReleaseNotes({ version: '2.0.9999', milestones: milestones.slice(0, 60) })));
});

test('the install, optional and verify sections name the exact assets for the version', () => {
  const notes = renderReleaseNotes({ version: '2.0.1234', milestones: [] });
  for (const text of [
    '# DUDE-DevTools 2.0.1234',
    'No milestone commits since the previous release.',
    'Download `DUDE-DevTools-Setup-2.0.1234.exe`',
    'Windows protected your PC',
    'More info',
    'Run anyway',
    'scoop install https://raw.githubusercontent.com/arahman200165/DUDE-DevTools/master/packaging/scoop/dude-devtools.json',
    'winget install arahman200165.DUDE-DevTools',
    'https://dudetools.top',
    '`DUDE-DevTools-Hub-Setup.exe`',
    '`DUDE-DevTools-Preview-2.0.1234.apk`',
    '`SHA256SUMS.txt`',
    'Get-FileHash .\\DUDE-DevTools-Setup-2.0.1234.exe -Algorithm SHA256',
    'CHANGELOG.md',
  ]) assert.ok(notes.includes(text), `missing: ${text}`);
});

test('rendering is deterministic', () => {
  const milestones = parseMilestoneCommits([line(1, 'Milestone 5: five')]);
  assert.equal(renderReleaseNotes({ version: '1.0.0', milestones }), renderReleaseNotes({ version: '1.0.0', milestones }));
});

test('the changelog groups milestones by month, newest first, with no trailing whitespace', () => {
  const changelog = renderChangelog(parseMilestoneCommits([
    line(3, 'Milestone 12: third  ', '2026-12-02'),
    line(2, 'Milestone 11: second', '2026-12-01'),
    line(1, 'Milestone 10: first', '2026-11-30'),
  ]));
  assert.ok(changelog.includes('## 2026-12\n\n- **Milestone 12** — third (2026-12-02)\n- **Milestone 11** — second (2026-12-01)\n\n## 2026-11\n\n- **Milestone 10** — first (2026-11-30)\n'));
  assert.ok(changelog.indexOf('## 2026-12') < changelog.indexOf('## 2026-11'));
  assert.ok(!/[ \t]+$/m.test(changelog));
  assert.ok(changelog.endsWith('\n') && !changelog.endsWith('\n\n'));
});
