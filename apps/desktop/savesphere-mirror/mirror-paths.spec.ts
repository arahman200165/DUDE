import { describe, expect, it } from 'vitest';
import { MIRROR_TEMP_DIR, conflictFileName, isSafeMirrorRelPath, mirrorParents, mirrorPathRefusal, mirrorRootKey, mirrorRootRefusal, mirrorRootsOverlap } from './mirror-paths';

describe('mirror relative paths', () => {
  it.each(['a.md', 'Work/Notes/a.md', '_attachments/abc-photo.png', 'Ünï cödé/ä.md'])('accepts %s', (p) => expect(isSafeMirrorRelPath(p)).toBe(true));

  it.each([
    ['', 'empty'], ['/etc/passwd', 'absolute'], ['C:/x.md', 'drive'], ['\\\\server\\share\\x', null], ['..', 'dot-segment'], ['a/../b.md', 'dot-segment'], ['./a.md', 'dot-segment'], ['a\\b.md', 'backslash'],
    ['a//b.md', 'segment'], ['a/b:c.md', 'forbidden-char'], ['CON.md', 'reserved-name'], ['a/nul', 'reserved-name'], ['a. /b.md', 'trailing-dot-or-space'], ['name.md.', 'trailing-dot-or-space'],
    ['.savesphere/x', 'state-dir'],
  ])('refuses %j', (p, why) => {
    const refusal = mirrorPathRefusal(p);
    expect(refusal).not.toBeNull();
    if (why !== null) expect(refusal).toBe(why);
  });

  it('refuses non-strings and over-long paths', () => {
    for (const bad of [undefined, null, 5, {}, ['a']]) expect(mirrorPathRefusal(bad)).not.toBeNull();
    expect(mirrorPathRefusal(`${'a'.repeat(300)}.md`)).toBe('too-long');
  });

  it('allows the state directory only when asked (temp files)', () => {
    expect(mirrorPathRefusal(`${MIRROR_TEMP_DIR}/x.tmp`)).toBe('state-dir');
    expect(mirrorPathRefusal(`${MIRROR_TEMP_DIR}/x.tmp`, { allowStateDir: true })).toBeNull();
  });

  it('lists the parent directories shallowest first', () => {
    expect(mirrorParents('a/b/c.md')).toEqual(['a', 'a/b']);
    expect(mirrorParents('c.md')).toEqual([]);
  });
});

describe('conflict file names', () => {
  const at = new Date('2026-12-09T10:05:00Z');
  it('keeps the folder and extension, names the device and time, and numbers retries', () => {
    expect(conflictFileName('Work/Plan.md', 'My PC', at)).toBe('Work/Plan (conflict My PC 2026-12-09 1005).md');
    expect(conflictFileName('Plan.md', 'PC', at, 3)).toBe('Plan (conflict PC 2026-12-09 1005 3).md');
  });
  it('neutralizes a hostile device label', () => {
    const name = conflictFileName('a.md', '../..\\evil/(x)', at);
    expect(name).not.toMatch(/[\\]|\.\.\//);
    expect(name.endsWith('.md')).toBe(true);
    expect(isSafeMirrorRelPath(name)).toBe(true);
  });
});

describe('mirror root rules', () => {
  it.each(['C:\\Notes', 'D:\\a\\b', '\\\\srv\\share\\Notes', '/home/me', '/mnt/data/notes'])('accepts %s', (r) => expect(mirrorRootRefusal(r)).toBeNull());
  it.each([
    ['C:\\', 'too-shallow'], ['C:/', 'too-shallow'], ['/', 'too-shallow'], ['/home', 'too-shallow'], ['\\\\srv\\share', 'too-shallow'], ['relative\\dir', 'not-absolute'], ['', 'not-absolute'],
    ['\\\\?\\C:\\Notes', 'device-path'], ['\\\\.\\PhysicalDrive0', 'device-path'], [`C:\\${'a'.repeat(200)}`, 'too-long'],
  ])('refuses %j', (r, why) => expect(mirrorRootRefusal(r)).toBe(why));
  it('refuses non-strings', () => { for (const bad of [undefined, null, 4, {}]) expect(mirrorRootRefusal(bad)).toBe('not-absolute'); });

  it('compares roots case-insensitively on Windows paths and detects nesting both ways', () => {
    expect(mirrorRootKey('C:\\Notes\\')).toBe(mirrorRootKey('c:/notes'));
    expect(mirrorRootsOverlap('C:\\Notes', 'c:\\notes\\sub')).toBe(true);
    expect(mirrorRootsOverlap('C:\\Notes\\sub', 'C:\\Notes')).toBe(true);
    expect(mirrorRootsOverlap('C:\\Notes', 'C:\\Notes2')).toBe(false);
    expect(mirrorRootsOverlap('/a/b', '/a/B')).toBe(false);
  });
});
