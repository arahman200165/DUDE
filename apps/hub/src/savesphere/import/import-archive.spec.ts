import { Zip, ZipDeflate, ZipPassThrough, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { ArchiveRefusedError, DEFAULT_ARCHIVE_LIMITS, checkArchivePath, openImportArchive } from './import-archive.js';
import type { ArchiveLimits, ArchiveRefusal } from './import-archive.js';

/**
 * The archive safety layer (32-SS3, Milestone 912, PD-197, PD-200): every cap and every path rule, on hostile archives built here with `fflate` (the real library an attacker would use). The reader
 * is exercised the way the parse worker uses it: a stream of chunks, entries one at a time.
 */
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

async function* chunked(bytes: Uint8Array, size = 7000): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, Math.min(bytes.length, at + size));
}

/** Reads every entry fully; returns path to text. */
async function readAll(bytes: Uint8Array, limits: Partial<ArchiveLimits> = {}, size?: number): Promise<Record<string, string>> {
  const archive = await openImportArchive(chunked(bytes, size), { limits });
  const out: Record<string, string> = {};
  for await (const entry of archive.entries()) out[entry.path] = await entry.text();
  return out;
}

async function refusal(bytes: Uint8Array, limits: Partial<ArchiveLimits> = {}): Promise<ArchiveRefusal> {
  try {
    await readAll(bytes, limits);
  } catch (error) {
    if (error instanceof ArchiveRefusedError) return error.reason;
    throw error;
  }
  throw new Error('the archive was accepted');
}

/** An archive with several entries of the same name, which `zipSync` (an object) cannot express. */
function zipWithDuplicates(): Uint8Array {
  const parts: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => { if (error !== null) throw error; parts.push(chunk); });
  for (const text of ['first', 'second']) {
    const file = new ZipPassThrough('same.txt');
    zip.add(file);
    file.push(enc(text), true);
  }
  zip.end();
  return Buffer.concat(parts);
}

describe('checkArchivePath', () => {
  const limits = { maxPathDepth: 32, maxPathLength: 1024 };

  it('normalises a safe path', () => {
    expect(checkArchivePath('a/b/c.txt', limits)).toBe('a/b/c.txt');
    expect(checkArchivePath('./a//b/c.txt', limits)).toBe('a/b/c.txt');
    expect(checkArchivePath('a\\b\\c.txt', limits)).toBe('a/b/c.txt');
    expect(checkArchivePath('dir/', limits)).toBe('dir');
    expect(checkArchivePath('a/..b/c...d', limits)).toBe('a/..b/c...d');
  });

  it.each([
    ['a zip-slip path', '../evil.txt'],
    ['a nested zip-slip path', 'a/b/../../../evil.txt'],
    ['a backslash zip-slip path', '..\\evil.txt'],
    ['a dot segment Windows would strip', 'a/.. /evil.txt'],
    ['a trailing-dots segment', 'a/.../evil.txt'],
    ['an absolute path', '/etc/passwd'],
    ['an absolute Windows path', '\\Windows\\system32\\x'],
    ['a drive path', 'C:/Windows/x'],
    ['a drive path with a backslash', 'c:\\x'],
    ['a UNC path', '\\\\server\\share\\x'],
    ['a UNC path with slashes', '//server/share/x'],
    ['a NUL byte', 'a\u0000b.txt'],
    ['a control character', 'a\u001fb.txt'],
    ['an empty name', ''],
    ['an empty segment path', '///'],
    ['a long segment', `${'a'.repeat(256)}.txt`],
    ['a long path', `${'a/'.repeat(600)}x`],
  ])('refuses %s', (_name, raw) => {
    expect(() => checkArchivePath(raw, limits)).toThrow(ArchiveRefusedError);
  });

  it('refuses a path nested deeper than the limit with its own reason', () => {
    try {
      checkArchivePath(`${'d/'.repeat(33)}f`, limits);
      throw new Error('accepted');
    } catch (error) {
      expect((error as ArchiveRefusedError).reason).toBe('too-deep');
    }
  });

  it('never puts the offending path in the refusal message', () => {
    try { checkArchivePath('../secret-name.txt', limits); } catch (error) { expect((error as Error).message).not.toContain('secret'); }
  });
});

describe('a normal archive', () => {
  it('yields every file in order with its text, and drops directory entries', async () => {
    const zip = zipSync({ 'a.txt': enc('alpha'), 'dir/': new Uint8Array(0), 'dir/b.txt': enc('beta'), 'dir/sub/c.txt': enc('gamma') });
    expect(await readAll(zip)).toEqual({ 'a.txt': 'alpha', 'dir/b.txt': 'beta', 'dir/sub/c.txt': 'gamma' });
  });

  it('reads the same archive delivered in tiny chunks, large chunks and stored without compression', async () => {
    const files = { 'one.md': enc('# one\n'.repeat(500)), 'two.md': enc('two'), 'empty.txt': new Uint8Array(0) };
    const expected = { 'one.md': '# one\n'.repeat(500), 'two.md': 'two', 'empty.txt': '' };
    const deflated = zipSync(files, { level: 6 });
    const stored = zipSync(files, { level: 0 });
    expect(await readAll(deflated, {}, 5)).toEqual(expected);
    expect(await readAll(deflated, {}, 1 << 20)).toEqual(expected);
    expect(await readAll(stored, {}, 13)).toEqual(expected);
  });

  it('keeps going after an entry the importer never read (it is drained and counted)', async () => {
    const zip = zipSync({ 'skip.txt': enc('x'.repeat(50_000)), 'keep.txt': enc('kept') });
    const archive = await openImportArchive(chunked(zip));
    const seen: string[] = [];
    for await (const entry of archive.entries()) {
      seen.push(entry.path);
      if (entry.path === 'keep.txt') expect(await entry.text()).toBe('kept');
    }
    expect(seen).toEqual(['skip.txt', 'keep.txt']);
  });

  it('treats a stopped-early body as drained and still enforces the caps while draining', async () => {
    const zip = zipSync({ 'big.txt': enc('y'.repeat(100_000)), 'after.txt': enc('after') });
    const archive = await openImportArchive(chunked(zip), { limits: { maxEntryBytes: 10_000 } });
    await expect((async () => {
      for await (const entry of archive.entries()) {
        for await (const chunk of entry.body()) { void chunk; break; }
      }
    })()).rejects.toMatchObject({ reason: 'entry-too-large' });
  });

  it('strips a byte order mark from text and bounds `bytes`', async () => {
    const zip = zipSync({ 'bom.txt': new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]), 'long.txt': enc('z'.repeat(1000)) });
    const archive = await openImportArchive(chunked(zip));
    for await (const entry of archive.entries()) {
      if (entry.path === 'bom.txt') expect(await entry.text()).toBe('hi');
      else await expect(entry.bytes(100)).rejects.toMatchObject({ reason: 'entry-too-large' });
    }
  });

  it('presents a single plain export file as one entry named after the file', async () => {
    const archive = await openImportArchive(chunked(enc('<en-export>hello</en-export>')), { fileName: 'notes.enex' });
    expect(archive.kind).toBe('file');
    const seen: Array<[string, string]> = [];
    for await (const entry of archive.entries()) seen.push([entry.path, await entry.text()]);
    expect(seen).toEqual([['notes.enex', '<en-export>hello</en-export>']]);
  });

  it('refuses a plain file over the entry cap, and names a hostile file name `file`', async () => {
    const archive = await openImportArchive(chunked(enc('q'.repeat(5000))), { fileName: '../../x', limits: { maxEntryBytes: 1000 } });
    const seen: string[] = [];
    await expect((async () => { for await (const entry of archive.entries()) { seen.push(entry.path); await entry.bytes(); } })()).rejects.toMatchObject({ reason: 'entry-too-large' });
    expect(seen).toEqual(['file']);
  });

  it('opens an empty archive and an empty input without entries', async () => {
    expect(await readAll(zipSync({}))).toEqual({});
    const empty = await openImportArchive(chunked(new Uint8Array(0)), { fileName: 'x.txt' });
    const seen: string[] = [];
    for await (const entry of empty.entries()) seen.push(entry.path);
    expect(seen).toEqual(['x.txt']);
  });
});

describe('hostile archives', () => {
  it('refuses zip-slip, absolute, drive and UNC entry names without reading any body', async () => {
    for (const name of ['../evil.txt', 'a/../../evil.txt', '/etc/passwd', 'C:/evil.txt', 'C:\\evil.txt', '\\\\server\\share\\evil.txt', '//server/share/evil.txt']) {
      expect(await refusal(zipSync({ 'fine.txt': enc('ok'), [name]: enc('x') })), name).toBe('unsafe-path');
    }
  });

  it('refuses a name with a NUL or control character, an over-long segment and an over-long path', async () => {
    expect(await refusal(zipSync({ 'a\u0000b.txt': enc('x') }))).toBe('unsafe-path');
    expect(await refusal(zipSync({ [`${'s'.repeat(256)}.txt`]: enc('x') }))).toBe('unsafe-path');
    expect(await refusal(zipSync({ [`${'p/'.repeat(600)}f.txt`]: enc('x') }))).toBe('unsafe-path');
  });

  it('refuses a path nested too deeply', async () => {
    expect(await refusal(zipSync({ [`${'d/'.repeat(40)}f.txt`]: enc('x') }))).toBe('too-deep');
    expect(await readAll(zipSync({ [`${'d/'.repeat(5)}f.txt`]: enc('x') }), { maxPathDepth: 6 })).toEqual({ 'd/d/d/d/d/f.txt': 'x' });
  });

  it('refuses the same path twice', async () => {
    expect(await refusal(zipWithDuplicates())).toBe('duplicate-path');
    // The same path spelled two ways is the same path.
    expect(await refusal(zipSync({ 'a/b.txt': enc('1'), './a//b.txt': enc('2') }))).toBe('duplicate-path');
  });

  it('refuses more entries than the cap (directories count)', async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 6; i += 1) files[`f${i}.txt`] = enc('x');
    expect(await refusal(zipSync(files), { maxEntries: 5 })).toBe('too-many-entries');
    expect(Object.keys(await readAll(zipSync(files), { maxEntries: 6 }))).toHaveLength(6);
  });

  it('refuses an entry over the per-entry cap and an archive over the total cap, by what they actually produce', async () => {
    expect(await refusal(zipSync({ 'big.txt': enc('b'.repeat(20_000)) }), { maxEntryBytes: 10_000 })).toBe('entry-too-large');
    expect(await refusal(zipSync({ 'a.txt': enc('a'.repeat(8000)), 'b.txt': enc('b'.repeat(8000)) }), { maxTotalBytes: 12_000, maxEntryBytes: 10_000 })).toBe('too-large');
  });

  it('refuses a deflate bomb on its compression ratio long before it expands', async () => {
    const bomb = zipSync({ 'bomb.txt': new Uint8Array(40 * 1024 * 1024) }, { level: 9 });
    expect(bomb.length).toBeLessThan(80_000);
    const archive = await openImportArchive(chunked(bomb), { limits: DEFAULT_ARCHIVE_LIMITS });
    let produced = 0;
    await expect((async () => {
      for await (const entry of archive.entries()) for await (const chunk of entry.body()) produced += chunk.byteLength;
    })()).rejects.toMatchObject({ reason: 'ratio' });
    // Stopped within a slice or two of the ratio floor, nowhere near the 40 MiB it holds.
    expect(produced).toBeLessThan(DEFAULT_ARCHIVE_LIMITS.ratioFloorBytes + 40 * 1024 * 1024 * 0.4);
  }, 60_000);

  it('stops a bomb whose entry is also over the entry cap with the cap that trips first, and a many-entry bomb on the total', async () => {
    const zeros = zipSync({ 'z.txt': new Uint8Array(3 * 1024 * 1024) }, { level: 9 });
    expect(await refusal(zeros, { maxEntryBytes: 1024 * 1024, maxRatio: 1_000_000 })).toBe('entry-too-large');
    const many: Record<string, Uint8Array> = {};
    for (let i = 0; i < 8; i += 1) many[`z${i}.txt`] = new Uint8Array(1024 * 1024);
    expect(await refusal(zipSync(many, { level: 9 }), { maxTotalBytes: 4 * 1024 * 1024, maxRatio: 1_000_000 })).toBe('too-large');
  }, 60_000);

  it('refuses a truncated archive and a signature followed by garbage as malformed', async () => {
    const noise = new Uint8Array(6000);
    for (let i = 0; i < noise.length; i += 1) noise[i] = (i * 2654435761) >>> 24;
    const zip = zipSync({ 'a.bin': noise, 'b.txt': enc('world') }, { level: 0 });
    expect(await refusal(zip.subarray(0, 3000))).toBe('malformed');
    const garbage = new Uint8Array(400);
    garbage.set([0x50, 0x4b, 0x03, 0x04]);
    for (let i = 4; i < garbage.length; i += 1) garbage[i] = (i * 97) % 251;
    const reason = await refusal(garbage);
    expect(['malformed', 'unsupported', 'unsafe-path', 'entry-too-large']).toContain(reason);
  });

  it('refuses a compression method it does not support', async () => {
    const zip = zipSync({ 'a.txt': enc('hello') });
    // The local file header: method at offset 8. 12 is bzip2.
    const patched = Uint8Array.from(zip);
    patched[8] = 12;
    patched[9] = 0;
    expect(await refusal(patched)).toBe('unsupported');
  });

  it('refuses nothing it should accept: a deflate entry written by the streaming API with a data descriptor', async () => {
    const parts: Uint8Array[] = [];
    const zip = new Zip((error, chunk) => { if (error !== null) throw error; parts.push(chunk); });
    const file = new ZipDeflate('streamed.txt', { level: 6 });
    zip.add(file);
    file.push(enc('streamed '.repeat(1000)), true);
    zip.end();
    expect(await readAll(Buffer.concat(parts))).toEqual({ 'streamed.txt': 'streamed '.repeat(1000) });
  });

  it('is deterministic for hostile input: a refusal is a value with a closed reason and no archive text in its message', async () => {
    const reasons = new Set<string>();
    for (const bytes of [zipSync({ '../secret-name-123.txt': enc('x') }), zipSync({ ['q/'.repeat(40) + 'secret-name-123']: enc('x') })]) {
      try { await readAll(bytes); } catch (error) {
        const refused = error as ArchiveRefusedError;
        reasons.add(refused.reason);
        expect(refused.message).not.toContain('secret-name-123');
      }
    }
    expect([...reasons].sort()).toEqual(['too-deep', 'unsafe-path']);
  });
});
