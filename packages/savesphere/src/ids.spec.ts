import { describe, expect, it } from 'vitest';
import { createUuidv7Generator, isBlockId, isItemId, isSha256Hex, isUuidV7, uuidv7, uuidv7Timestamp } from './ids.js';

const filled = (byte: number) => (n: number) => new Uint8Array(n).fill(byte);

describe('uuidv7', () => {
  it('is a v7 UUID that carries the injected clock', () => {
    const id = uuidv7(() => 1_700_000_000_123, filled(0xab));
    expect(isUuidV7(id)).toBe(true);
    expect(uuidv7Timestamp(id)).toBe(1_700_000_000_123);
  });

  it('sorts by time', () => {
    const a = uuidv7(() => 1_700_000_000_000, filled(0xff));
    const b = uuidv7(() => 1_700_000_001_000, filled(0x00));
    expect(a < b).toBe(true);
  });

  it('refuses a short random source', () => {
    expect(() => uuidv7(() => 1, () => new Uint8Array(4))).toThrow(/too few bytes/);
  });

  it('has no timestamp for a non-UUIDv7', () => {
    expect(uuidv7Timestamp('00000000-0000-4000-8000-000000000000')).toBeNull();
    expect(uuidv7Timestamp('nope')).toBeNull();
  });
});

describe('createUuidv7Generator', () => {
  it('is strictly increasing when the clock repeats or steps back', () => {
    const times = [1000, 1000, 1000, 900, 1001];
    let i = 0;
    const next = createUuidv7Generator(() => times[i++], filled(0x11));
    const ids = times.map(() => next());
    for (let k = 1; k < ids.length; k++) expect(ids[k] > ids[k - 1]).toBe(true);
    expect(ids.every(isUuidV7)).toBe(true);
  });

  it('advances the timestamp by a millisecond when the counter overflows', () => {
    const next = createUuidv7Generator(() => 5000, filled(0x00));
    const ids = Array.from({ length: 5000 }, () => next());
    for (let k = 1; k < ids.length; k++) expect(ids[k] > ids[k - 1]).toBe(true);
    expect(uuidv7Timestamp(ids[ids.length - 1])).toBeGreaterThan(5000);
  });

  it('keeps no state between generators', () => {
    const a = createUuidv7Generator(() => 2000, filled(0x22));
    a(); a();
    const b = createUuidv7Generator(() => 2000, filled(0x22));
    expect(b()).toBe(createUuidv7Generator(() => 2000, filled(0x22))());
  });
});

describe('validators', () => {
  it('accepts v7 item IDs only', () => {
    expect(isItemId(uuidv7(() => 1_700_000_000_000, filled(1)))).toBe(true);
    expect(isItemId('00000000-0000-4000-8000-000000000000')).toBe(false);
    expect(isItemId(42)).toBe(false);
  });

  it('accepts URL-safe block IDs without wikilink delimiters', () => {
    expect(isBlockId('b0abc123def456')).toBe(true);
    expect(isBlockId('')).toBe(false);
    expect(isBlockId('a|b')).toBe(false);
    expect(isBlockId('a]b')).toBe(false);
    expect(isBlockId('x'.repeat(65))).toBe(false);
  });

  it('accepts lowercase hex SHA-256 only', () => {
    expect(isSha256Hex('a'.repeat(64))).toBe(true);
    expect(isSha256Hex('A'.repeat(64))).toBe(false);
    expect(isSha256Hex('a'.repeat(63))).toBe(false);
  });
});
