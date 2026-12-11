import { describe, expect, it } from 'vitest';
import { MIRROR_INK_DOC_DIR, inkLinksToMirrorPaths, isMirrorSidecarPath, mirrorInkDirName, mirrorInkSidecarPath, mirrorPathsToInkLinks } from './mirror-layout.js';

const FILE = 'Trip notes [a1b2c3d4].md';
const DOC = 'Intro ^p1\n\n![ink](item.ink/b0001.svg) ^b0001\n\n![A chart](../_attachments/aaaa1111-chart.png) ^img1\n';

describe('mirror ink sidecars', () => {
  it('names the directory and the files from the mirror file name', () => {
    expect(mirrorInkDirName(FILE)).toBe('Trip notes [a1b2c3d4].ink');
    expect(mirrorInkSidecarPath('', FILE, 'b0001')).toBe('Trip notes [a1b2c3d4].ink/b0001.svg');
    expect(mirrorInkSidecarPath('Work/2026', FILE, 'b0001')).toBe('Work/2026/Trip notes [a1b2c3d4].ink/b0001.svg');
    expect(mirrorInkSidecarPath('', FILE, '../x')).toBeNull();
    expect(mirrorInkSidecarPath('', FILE, '')).toBeNull();
  });

  it('recognizes the files the mirror wrote and nothing else', () => {
    expect(isMirrorSidecarPath('Trip notes [a1b2c3d4].ink/b0001.svg')).toBe(true);
    expect(isMirrorSidecarPath('Work/Trip notes [a1b2c3d4].ink/b0001.svg')).toBe(true);
    for (const path of ['a.svg', 'x/a.svg', 'x.ink', '.ink/a.svg', 'x.ink/a.png', 'x.ink/a b.svg', 'x.ink/../a.svg', 'Trip.md']) expect(isMirrorSidecarPath(path), path).toBe(false);
  });

  it('rewrites the document form to the file\'s own directory and back, leaving code alone', () => {
    const out = inkLinksToMirrorPaths(DOC, FILE);
    expect(out).toContain('![ink](Trip%20notes%20[a1b2c3d4].ink/b0001.svg) ^b0001');
    expect(out).toContain('![A chart](../_attachments/aaaa1111-chart.png) ^img1');
    expect(mirrorPathsToInkLinks(out, FILE)).toBe(DOC);
    const code = '```\n![ink](item.ink/b0001.svg)\n```\n';
    expect(inkLinksToMirrorPaths(code, FILE)).toBe(code);
    expect(inkLinksToMirrorPaths('no ink here\n', FILE)).toBe('no ink here\n');
  });

  it('leaves a link into another directory as the file has it', () => {
    const other = '![ink](Elsewhere.ink/b0001.svg) ^b0001\n';
    expect(mirrorPathsToInkLinks(other, FILE)).toBe(other);
    expect(inkLinksToMirrorPaths(other, FILE)).toBe(other);
    expect(MIRROR_INK_DOC_DIR).toBe('item.ink');
  });
});
