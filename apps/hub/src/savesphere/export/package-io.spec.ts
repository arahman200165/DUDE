import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { tarEnd, tarHeader, tarPadding } from '@dude-devtools/savesphere';
import { PackageFormatError, readPackage, readPackageToMap } from './package-reader.js';
import { createPackageWriter } from './package-writer.js';

/** The package writer and reader against each other and against hostile archives (Milestone 885): the reader is what the importer of 886 will stand on. */
const dirs: string[] = [];
const scratch = (): string => { const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-pkg-')); dirs.push(dir); return dir; };
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true }); });

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const noise = (size: number): Uint8Array => { const out = new Uint8Array(size); let x = 1; for (let i = 0; i < size; i += 1) { x = (x * 48271) % 2147483647; out[i] = x & 0xff; } return out; };
const collect = async (file: string): Promise<Array<{ path: string; size: number }>> => { const seen: Array<{ path: string; size: number }> = []; for await (const entry of readPackage(file)) { seen.push({ path: entry.path, size: entry.size }); } return seen; };

/** A raw archive made by hand, so a hostile header can be written that the writer never would. */
function rawArchive(entries: Array<{ header: Uint8Array; body: Uint8Array }>, end = true): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const { header, body } of entries) { parts.push(header, body, new Uint8Array(tarPadding(body.length))); }
  if (end) parts.push(tarEnd());
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

describe('package writer and reader', () => {
  it('round-trips buffers and streams of any size, byte for byte, with the hash and size the writer reports', async () => {
    const file = path.join(scratch(), 'p.tar.gz');
    const writer = createPackageWriter(file, 1_700_000_000);
    const small = bytes('hello');
    const big = noise(3 * 1024 * 1024 + 17);
    const reported = [
      await writer.addBuffer('items/a.md', small),
      await writer.addStream('originals/big.bin', big.length, (async function* () { for (let i = 0; i < big.length; i += 65_536) yield big.subarray(i, i + 65_536); })()),
      await writer.addBuffer('items/empty.md', new Uint8Array(0)),
      await writer.addBuffer('structure.json', bytes('{"é":"✓"}')),
    ];
    await writer.finish();
    expect(reported[0]).toEqual({ bytes: 5, sha256: sha(small) });
    expect(reported[1]).toEqual({ bytes: big.length, sha256: sha(big) });

    const files = await readPackageToMap(file);
    expect([...files.keys()]).toEqual(['items/a.md', 'originals/big.bin', 'items/empty.md', 'structure.json']);
    expect(Buffer.from(files.get('items/a.md')!).toString()).toBe('hello');
    expect(Buffer.compare(files.get('originals/big.bin')!, Buffer.from(big))).toBe(0);
    expect(files.get('items/empty.md')!.length).toBe(0);
    expect(Buffer.from(files.get('structure.json')!).toString()).toBe('{"é":"✓"}');
  });

  it('refuses a stream shorter or longer than declared and refuses to overwrite a file', async () => {
    const dir = scratch();
    const file = path.join(dir, 'p.tar.gz');
    const writer = createPackageWriter(file, 0);
    await expect(writer.addStream('a.bin', 10, (async function* () { yield new Uint8Array(9); })())).rejects.toThrow('export-entry-size-mismatch');
    await writer.abort();
    const again = createPackageWriter(file, 0);
    await again.addBuffer('x', bytes('1')).catch(() => undefined);
    await expect(again.finish()).rejects.toThrow(/EEXIST/);
    await again.abort().catch(() => undefined);
    const writer2 = createPackageWriter(path.join(dir, 'q.tar.gz'), 0);
    await expect(writer2.addStream('a.bin', 4, (async function* () { yield new Uint8Array(5); })())).rejects.toThrow('export-entry-size-mismatch');
    await writer2.abort();
  });

  it('lets a consumer stop early without desynchronising the next entry', async () => {
    const file = path.join(scratch(), 'p.tar.gz');
    const writer = createPackageWriter(file, 0);
    await writer.addBuffer('one.bin', noise(5000));
    await writer.addBuffer('two.md', bytes('second'));
    await writer.finish();
    const seen: string[] = [];
    for await (const entry of readPackage(file)) { seen.push(entry.path); if (entry.path === 'two.md') { const parts: Buffer[] = []; for await (const c of entry.body) parts.push(Buffer.from(c)); expect(Buffer.concat(parts).toString()).toBe('second'); } }
    expect(seen).toEqual(['one.bin', 'two.md']);
  });

  it('refuses a truncated archive, a missing end marker, a corrupt gzip stream and a flipped header byte', async () => {
    const dir = scratch();
    const file = path.join(dir, 'p.tar.gz');
    const writer = createPackageWriter(file, 0);
    await writer.addBuffer('a.md', noise(2000));
    await writer.addBuffer('b.md', bytes('b'));
    await writer.finish();
    const whole = readFileSync(file);

    const cut = path.join(dir, 'cut.tar.gz');
    writeFileSync(cut, whole.subarray(0, Math.floor(whole.length / 2)));
    await expect(collect(cut)).rejects.toThrow();

    const noEnd = path.join(dir, 'noend.tar.gz');
    writeFileSync(noEnd, gzipSync(rawArchive([{ header: tarHeader('a.md', 3, 0), body: bytes('abc') }], false)));
    await expect(collect(noEnd)).rejects.toBeInstanceOf(PackageFormatError);

    const garbage = path.join(dir, 'garbage.tar.gz');
    writeFileSync(garbage, Buffer.from('this is not gzip at all'));
    await expect(collect(garbage)).rejects.toThrow();

    const header = Buffer.from(tarHeader('a.md', 3, 0));
    header[0] = header[0]! ^ 0x20; // the checksum no longer matches
    const flipped = path.join(dir, 'flipped.tar.gz');
    writeFileSync(flipped, gzipSync(rawArchive([{ header, body: bytes('abc') }])));
    await expect(collect(flipped)).rejects.toBeInstanceOf(PackageFormatError);
  });

  it('refuses entries that are not regular files: a symlink, a directory and an extension header', async () => {
    const dir = scratch();
    for (const [name, flag] of [['symlink', '2'], ['directory', '5'], ['pax', 'x'], ['gnu-long-name', 'L'], ['hardlink', '1']] as const) {
      const header = Buffer.from(tarHeader('evil', 0, 0));
      header[156] = flag.charCodeAt(0);
      // Recompute the checksum so only the type flag is wrong.
      header.fill(0x20, 148, 156);
      let sum = 0;
      for (const b of header) sum += b;
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
      const file = path.join(dir, `${name}.tar.gz`);
      writeFileSync(file, gzipSync(rawArchive([{ header, body: new Uint8Array(0) }])));
      await expect(collect(file), name).rejects.toBeInstanceOf(PackageFormatError);
    }
  });

  it('refuses a path that appears twice and an entry too large to read whole', async () => {
    const dir = scratch();
    const twice = path.join(dir, 'twice.tar.gz');
    writeFileSync(twice, gzipSync(rawArchive([{ header: tarHeader('a.md', 1, 0), body: bytes('1') }, { header: tarHeader('a.md', 1, 0), body: bytes('2') }])));
    await expect(readPackageToMap(twice)).rejects.toThrow(/twice/);
    const big = path.join(dir, 'big.tar.gz');
    writeFileSync(big, gzipSync(rawArchive([{ header: tarHeader('a.bin', 100, 0), body: new Uint8Array(100) }])));
    await expect(readPackageToMap(big, 50)).rejects.toThrow(/too large/);
  });
});
