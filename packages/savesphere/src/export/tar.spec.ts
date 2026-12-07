import { describe, expect, it } from 'vitest';
import { TAR_BLOCK, parseTarHeader, splitTarPath, tarEnd, tarHeader, tarPadding } from './tar.js';

describe('ustar header', () => {
  it('round-trips path, size and type', () => {
    const header = tarHeader('items/Meeting notes.md', 1234, 1_700_000_000);
    expect(header).toHaveLength(TAR_BLOCK);
    expect(parseTarHeader(header)).toEqual({ path: 'items/Meeting notes.md', size: 1234, typeflag: '0' });
  });

  it('uses the prefix field for a long directory-plus-name path', () => {
    const name = 'n'.repeat(96);
    const path = `originals/${name}.bin`;
    expect(splitTarPath(path)).toEqual({ prefix: 'originals', name: `${name}.bin` });
    expect(parseTarHeader(tarHeader(path, 1, 0))?.path).toBe(path);
    expect(splitTarPath('x'.repeat(300))).toBeNull();
    expect(() => tarHeader('x'.repeat(300), 1, 0)).toThrow();
  });

  it('writes sizes over 8 GiB in base-256 and reads them back', () => {
    const size = 9 * 1024 ** 3 + 5;
    expect(parseTarHeader(tarHeader('originals/big.bin', size, 0))?.size).toBe(size);
  });

  it('round-trips a UTF-8 name and detects a corrupted header', () => {
    const header = tarHeader('items/日本語.md', 7, 0);
    expect(parseTarHeader(header)?.path).toBe('items/日本語.md');
    header[10] ^= 1;
    expect(() => parseTarHeader(header)).toThrow(/checksum/);
  });

  it('recognises the end block and pads to whole blocks', () => {
    expect(parseTarHeader(new Uint8Array(TAR_BLOCK))).toBeNull();
    expect(tarEnd()).toHaveLength(1024);
    expect([0, 1, 511, 512, 513].map(tarPadding)).toEqual([0, 511, 1, 0, 511]);
  });
});
