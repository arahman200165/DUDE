import { describe, expect, it } from 'vitest';
import { createExportPathAllocator, exportKindOfPath, isSafeExportName, isSafeExportPath, markdownStemOf, originalNameParts, sanitizeExportStem } from './paths.js';

const HOSTILE = ['..', '.', '../etc/passwd', '/etc/passwd', 'C:\\Windows\\win.ini', 'a\0b', 'CON', 'con.txt', 'NUL', 'Com1.md', 'lpt9', 'aux.tar.gz', '', ' ', '...', 'name.', 'name ', '-rf', '.hidden', 'a/b', 'a\\b', 'tab\there', 'rlo\u202Egpj.exe', 'x'.repeat(200), 'é'.normalize('NFD') + 'x'];

describe('export path safety', () => {
  it('accepts an ink sidecar only as items/<name>.ink/<blockId>.svg', () => {
    for (const path of ['items/Meeting notes.ink/b0001.svg', 'items/a.ink/B_x-9.svg']) expect(isSafeExportPath(path), path).toBe(true);
    for (const path of ['items/a.ink/b.png', 'items/a/b0001.svg', 'items/a.ink/../b.svg', 'items/a.ink/b0001.svg/x', 'originals/a.ink/b0001.svg', 'items/CON.ink/b0001.svg', 'items/a.ink/b 1.svg', 'items/.ink/b0001.svg', 'items/' + 'x'.repeat(100) + '.ink/b0001.svg', 'items/a.ink/' + 'x'.repeat(70) + '.svg']) expect(isSafeExportPath(path), path).toBe(false);
  });

  it('accepts ordinary names and the fixed layout', () => {
    for (const path of ['manifest.json', 'structure.json', 'vault.enc', 'items/Meeting notes.md', 'items/日本語のノート.md', 'originals/photo (2).jpg', 'states/0192a5c2-7a3b-7c3d-8e3f-123456789abc.json', 'originals/_underscore']) {
      expect(isSafeExportPath(path), path).toBe(true);
    }
  });

  it('refuses traversal, absolute, backslash, drive, NUL, control, bidi and reserved names', () => {
    for (const name of HOSTILE) expect(isSafeExportName(name), JSON.stringify(name)).toBe(false);
    for (const path of ['../manifest.json', 'items/../manifest.json', '/items/a.md', 'items//a.md', 'items/a/b.md', 'other/a.md', 'items/a.txt', 'items/CON.md', 'items/a\0.md', 'items/a\\b.md', 'states/../x.json', 'states/a b.json', 'originals', 'items', 'MANIFEST.json', 'vault.enc/x', 'items/' + 'x'.repeat(120) + '.md']) {
      expect(isSafeExportPath(path), JSON.stringify(path)).toBe(false);
    }
  });

  it('refuses a name that is not NFC', () => {
    expect(isSafeExportName('é.md'.normalize('NFD'))).toBe(false);
    expect(isSafeExportName('é.md'.normalize('NFC'))).toBe(true);
  });

  it('maps every hostile display name to a safe stem', () => {
    for (const name of HOSTILE) {
      const stem = markdownStemOf(name);
      expect(isSafeExportPath(`items/${stem}.md`), JSON.stringify(name)).toBe(true);
      const { stem: s, ext } = originalNameParts(name);
      expect(isSafeExportPath(`originals/${s}${ext}`), JSON.stringify(name)).toBe(true);
    }
    expect(markdownStemOf('../../etc/passwd')).toBe('etc_passwd');
    expect(markdownStemOf('CON')).toBe('_CON');
    expect(markdownStemOf('   ')).toBe('untitled');
    expect(sanitizeExportStem('a<b>:c|d?e*f', 'x')).toBe('a_b_c_d_e_f');
  });

  it('keeps long names within 96 UTF-8 bytes, cutting on a code point', () => {
    const stem = markdownStemOf('😀'.repeat(100) + 'é'.repeat(100));
    expect(new TextEncoder().encode(`${stem}.md`).length).toBeLessThanOrEqual(96);
    expect(isSafeExportPath(`items/${stem}.md`)).toBe(true); // emoji are not letters: replaced by one underscore
    const kanji = markdownStemOf('字'.repeat(100));
    expect(isSafeExportPath(`items/${kanji}.md`)).toBe(true);
    expect(new TextEncoder().encode(`${kanji}.md`).length).toBeLessThanOrEqual(96);
  });

  it('splits an original name into a safe stem and a lower-cased extension', () => {
    expect(originalNameParts('Report Final.PDF')).toEqual({ stem: 'Report Final', ext: '.pdf' });
    expect(originalNameParts('archive.tar.gz')).toEqual({ stem: 'archive.tar', ext: '.gz' });
    expect(originalNameParts('noext')).toEqual({ stem: 'noext', ext: '' });
    expect(originalNameParts('weird.ex t')).toEqual({ stem: 'weird.ex t', ext: '' });
  });

  it('allocates unique paths: case, Unicode normalisation and truncation collisions get a numbered suffix', () => {
    const allocator = createExportPathAllocator();
    expect(allocator.claim('items', 'Note', '.md')).toBe('items/Note.md');
    expect(allocator.claim('items', 'note', '.md')).toBe('items/note (2).md');
    expect(allocator.claim('items', 'NOTE', '.md')).toBe('items/NOTE (3).md');
    const composed = 'caf\u00e9';
    const decomposed = 'cafe\u0301';
    expect(allocator.claim('items', composed, '.md')).toBe(`items/${composed}.md`);
    expect(allocator.claim('items', decomposed.normalize('NFC'), '.md')).toBe(`items/${composed} (2).md`);
    expect(allocator.claim('originals', 'Note', '.md')).toBe('originals/Note.md');
    const long = 'a'.repeat(95);
    const first = allocator.claim('items', long, '.md');
    const second = allocator.claim('items', long, '.md');
    expect(first).not.toBe(second);
    for (const path of [first, second]) { expect(isSafeExportPath(path)).toBe(true); expect(path.length).toBeLessThanOrEqual(6 + 96); }
  });

  it('derives the part kind from the path', () => {
    expect(exportKindOfPath('items/a.md')).toBe('item-markdown');
    expect(exportKindOfPath('originals/a.png')).toBe('original');
    expect(exportKindOfPath('items/a.ink/b0001.svg')).toBe('item-ink');
    expect(exportKindOfPath('structure.json')).toBe('structure');
    expect(exportKindOfPath('states/x.json')).toBe('structure');
    expect(exportKindOfPath('vault.enc')).toBe('vault');
    expect(exportKindOfPath('manifest.json')).toBeNull();
    expect(exportKindOfPath('../x')).toBeNull();
  });
});
