import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CAPTURE_CHANNELS } from './capture.js';
import { deriveCaptureKey, fileDedupeKey, isCaptureKey, urlDedupeKey } from './dedupe.js';

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

describe('capture idempotency keys', () => {
  it('accepts a UUIDv7, a SHA-256 hex and the bounds, and nothing else', () => {
    expect(isCaptureKey('0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11')).toBe(true);
    expect(isCaptureKey('a'.repeat(64))).toBe(true);
    expect(isCaptureKey('abcdefgh')).toBe(true);
    expect(isCaptureKey('abcdefg')).toBe(false);
    expect(isCaptureKey('a'.repeat(128))).toBe(true);
    expect(isCaptureKey('a'.repeat(129))).toBe(false);
    expect(isCaptureKey('has space 123')).toBe(false);
    expect(isCaptureKey('slash/slash1')).toBe(false);
    expect(isCaptureKey('colon:colon1')).toBe(false);
    expect(isCaptureKey(12345678)).toBe(false);
    expect(isCaptureKey(undefined)).toBe(false);
  });

  it('derives a server-side key as the SHA-256 of channel:sourceId, which is itself a valid key', () => {
    const key = deriveCaptureKey('gmail', '18c2f0a1b2c3d4e5', sha256Hex);
    expect(key).toBe(createHash('sha256').update('gmail:18c2f0a1b2c3d4e5', 'utf8').digest('hex'));
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(isCaptureKey(key)).toBe(true);
    // deterministic, and a different channel or source is a different key
    expect(deriveCaptureKey('gmail', '18c2f0a1b2c3d4e5', sha256Hex)).toBe(key);
    expect(deriveCaptureKey('imap', '18c2f0a1b2c3d4e5', sha256Hex)).not.toBe(key);
    expect(deriveCaptureKey('gmail', '18c2f0a1b2c3d4e6', sha256Hex)).not.toBe(key);
  });

  it('hashes the UTF-8 bytes, so a non-ASCII source id is stable', () => {
    const id = '<ünï@exämple.test>';
    expect(deriveCaptureKey('mail-forward', id, sha256Hex)).toBe(createHash('sha256').update(`mail-forward:${id}`, 'utf8').digest('hex'));
  });

  it('is defined for every channel, and refuses an unknown channel and an empty source id', () => {
    for (const channel of CAPTURE_CHANNELS) expect(deriveCaptureKey(channel, 'x', sha256Hex)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => deriveCaptureKey('sms' as never, 'x', sha256Hex)).toThrow(/Unknown capture channel/);
    expect(() => deriveCaptureKey('gmail', '', sha256Hex)).toThrow(/non-empty source id/);
  });

  it('cannot collide across the channel boundary (the colon is part of the hashed text)', () => {
    expect(deriveCaptureKey('imap', 'a:b', sha256Hex)).not.toBe(deriveCaptureKey('imap', 'a', sha256Hex));
  });
});

describe('dedupe keys', () => {
  it('uses the SHA-256 for a file and refuses a malformed digest', () => {
    const sha = sha256Hex(new Uint8Array([1, 2, 3]));
    expect(fileDedupeKey(sha)).toEqual({ kind: 'sha256', key: sha });
    expect(fileDedupeKey(sha.toUpperCase())).toBeNull();
    expect(fileDedupeKey('abc')).toBeNull();
    expect(fileDedupeKey('')).toBeNull();
  });

  it('uses the normalized URL for a bookmark, so tracking noise does not make a new key', () => {
    const a = urlDedupeKey('https://Example.com/post?utm_source=x&id=1#c');
    const b = urlDedupeKey('https://example.com:443/post?id=1&fbclid=z');
    expect(a).toEqual({ kind: 'url', key: 'https://example.com/post?id=1' });
    expect(b).toEqual(a);
    expect(urlDedupeKey('https://example.com/post?id=2')).not.toEqual(a);
    expect(urlDedupeKey('ftp://example.com/x')).toBeNull();
    expect(urlDedupeKey('not a url')).toBeNull();
  });
});
