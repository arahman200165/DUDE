import { describe, expect, it } from 'vitest';
import { CAPTURE_DEFAULT_MAX_FILE_BYTES, DEFAULT_FOLDER_CAPTURE_SETTINGS } from '@dude-devtools/contracts/fs/watch-types';
import { createCaptureFilter, isNoteName, parseCaptureSettings, sanitizeStoredCapture } from './capture-settings';

describe('parseCaptureSettings', () => {
  it('defaults to off with a 1 GiB limit and takes a partial update on top of the current settings', () => {
    expect(DEFAULT_FOLDER_CAPTURE_SETTINGS).toEqual({ enabled: false, include: [], exclude: [], maxFileBytes: CAPTURE_DEFAULT_MAX_FILE_BYTES });
    expect(CAPTURE_DEFAULT_MAX_FILE_BYTES).toBe(1024 ** 3);
    const parsed = parseCaptureSettings({ enabled: true, include: [' **/*.md ', '**/*.md', '*.pdf'] });
    expect(parsed).toEqual({ ok: true, settings: { enabled: true, include: ['**/*.md', '*.pdf'], exclude: [], maxFileBytes: 1024 ** 3 } });
    if (parsed.ok) expect(parseCaptureSettings({ maxFileBytes: 5000 }, parsed.settings)).toMatchObject({ ok: true, settings: { enabled: true, include: ['**/*.md', '*.pdf'], maxFileBytes: 5000 } });
  });

  it.each([
    ['not an object', 'on'], ['an array', []], ['an unknown key', { enabled: true, shell: 'x' }], ['a non-boolean flag', { enabled: 'yes' }],
    ['a non-list', { include: '*.md' }], ['a non-string glob', { exclude: [1] }], ['an empty glob', { include: ['  '] }], ['a long glob', { include: ['a'.repeat(300)] }],
    ['too many globs', { include: Array.from({ length: 51 }, (_, i) => `g${i}`) }], ['a drive glob', { include: ['C:\\secret\\**'] }], ['a parent glob', { exclude: ['../outside/**'] }],
    ['a control character', { include: ['a\u0001b'] }], ['a limit below 1 KiB', { maxFileBytes: 10 }], ['a limit over 4 GiB', { maxFileBytes: 5 * 1024 ** 3 }],
    ['a fractional limit', { maxFileBytes: 2048.5 }], ['a string limit', { maxFileBytes: '2048' }],
  ])('refuses %s', (_name, raw) => {
    const parsed = parseCaptureSettings(raw);
    expect(parsed.ok).toBe(false);
  });

  it('a damaged stored value falls back to off, never on', () => {
    expect(sanitizeStoredCapture({ enabled: true, maxFileBytes: 'x' })).toEqual(DEFAULT_FOLDER_CAPTURE_SETTINGS);
    expect(sanitizeStoredCapture(undefined)).toBeUndefined();
    expect(sanitizeStoredCapture({ enabled: true })?.enabled).toBe(true);
  });
});

describe('createCaptureFilter', () => {
  it('excludes temp names, default folders and own globs; include narrows; exclude wins', () => {
    const f = createCaptureFilter({ include: ['**/*.md'], exclude: ['private/**'] });
    for (const rel of ['~$a.md', 'x.md.tmp', 'node_modules', '.git', 'private/a.md', '.DS_Store', 'dl.crdownload']) expect(f.excluded(rel), rel).toBe(true);
    for (const rel of ['a.md', 'sub/b.md']) expect(f.excluded(rel), rel).toBe(false);
    expect(f.included('a.md')).toBe(true);
    expect(f.included('sub/a.md')).toBe(true);
    expect(f.included('a.pdf')).toBe(false);
    expect(createCaptureFilter({ include: [], exclude: [] }).included('anything.bin')).toBe(true);
  });

  it('notes are .md files, in any case', () => {
    expect(isNoteName('a/b.MD')).toBe(true);
    expect(isNoteName('a.markdown')).toBe(false);
    expect(isNoteName('a.md.txt')).toBe(false);
  });
});
