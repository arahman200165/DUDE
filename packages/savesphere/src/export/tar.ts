/**
 * A minimal ustar writer and header reader (Milestone 885): regular files only, two-level paths that always fit `name` and `prefix`, sizes above 8 GiB
 * in the base-256 form every modern tar reads. Pure and host-free: the Hub streams the bytes through `node:zlib`, an importer parses with `parseTarHeader`.
 * A package opens in any tar tool (Windows 11 `tar -xf`, 7-Zip, `tar -xzf`).
 */
export const TAR_BLOCK = 512;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function putString(block: Uint8Array, offset: number, length: number, text: string): void {
  const bytes = encoder.encode(text);
  if (bytes.length > length) throw new Error('tar field overflow');
  block.set(bytes, offset);
}

function putOctal(block: Uint8Array, offset: number, length: number, value: number): void {
  const digits = Math.trunc(value).toString(8).padStart(length - 1, '0');
  if (digits.length > length - 1) throw new Error('tar octal overflow');
  putString(block, offset, length, digits);
}

/** Splits a path into the ustar `prefix` and `name`; null when it cannot fit (name over 100 bytes or prefix over 155). */
export function splitTarPath(path: string): { prefix: string; name: string } | null {
  if (encoder.encode(path).length <= 100) return { prefix: '', name: path };
  const slash = path.lastIndexOf('/');
  if (slash <= 0) return null;
  const prefix = path.slice(0, slash);
  const name = path.slice(slash + 1);
  return encoder.encode(prefix).length <= 155 && encoder.encode(name).length <= 100 ? { prefix, name } : null;
}

/** The 512-byte header of a regular file. `mtimeSeconds` is Unix seconds. */
export function tarHeader(path: string, size: number, mtimeSeconds: number): Uint8Array {
  const split = splitTarPath(path);
  if (split === null) throw new Error('tar path too long');
  const block = new Uint8Array(TAR_BLOCK);
  putString(block, 0, 100, split.name);
  putOctal(block, 100, 8, 0o644);
  putOctal(block, 108, 8, 0);
  putOctal(block, 116, 8, 0);
  if (size < 8 ** 11) putOctal(block, 124, 12, size);
  else {
    block[124] = 0x80;
    let rest = BigInt(size);
    for (let i = 135; i >= 128; i--) { block[i] = Number(rest & 0xffn); rest >>= 8n; }
  }
  putOctal(block, 136, 12, mtimeSeconds);
  block.fill(0x20, 148, 156);
  block[156] = 0x30;
  putString(block, 257, 6, 'ustar');
  block[262] = 0;
  putString(block, 263, 2, '00');
  putString(block, 345, 155, split.prefix);
  let sum = 0;
  for (const byte of block) sum += byte;
  putString(block, 148, 7, sum.toString(8).padStart(6, '0'));
  block[154] = 0;
  block[155] = 0x20;
  return block;
}

/** Zero padding that brings a body of `size` bytes to a whole number of blocks. */
export const tarPadding = (size: number): number => (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK;
/** The end-of-archive marker. */
export const tarEnd = (): Uint8Array => new Uint8Array(TAR_BLOCK * 2);

export interface TarHeader { path: string; size: number; typeflag: string }

/** Parses one header block. Null for an end block (all zeros). Throws on a bad checksum or an unreadable field; only ustar names (prefix and name) are read. */
export function parseTarHeader(block: Uint8Array): TarHeader | null {
  if (block.length !== TAR_BLOCK) throw new Error('tar header must be 512 bytes');
  if (block.every((byte) => byte === 0)) return null;
  const copy = block.slice();
  copy.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of copy) sum += byte;
  const storedText = decoder.decode(block.subarray(148, 156)).replace(/\0.*$/s, '').trim();
  if (!/^[0-7]+$/.test(storedText) || Number.parseInt(storedText, 8) !== sum) throw new Error('tar header checksum mismatch');
  const field = (offset: number, length: number): string => decoder.decode(block.subarray(offset, offset + length)).replace(/\0.*$/s, '');
  const name = field(0, 100);
  const prefix = field(345, 155);
  let size: number;
  if ((block[124]! & 0x80) !== 0) {
    let value = 0n;
    for (let i = 125; i < 136; i++) value = (value << 8n) | BigInt(block[i]!);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('tar size too large');
    size = Number(value);
  } else {
    const sizeText = field(124, 12).trim();
    if (!/^[0-7]+$/.test(sizeText)) throw new Error('tar size unreadable');
    size = Number.parseInt(sizeText, 8);
  }
  return { path: prefix.length === 0 ? name : `${prefix}/${name}`, size, typeflag: String.fromCharCode(block[156]!) };
}
