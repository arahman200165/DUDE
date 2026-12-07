import { describe, expect, it } from 'vitest';
import { CAPTURE_TEXT_MAX_BYTES } from './limits.js';
import { isCaptureTextWithinLimit, utf8ByteLength } from './text-bytes.js';

describe('utf8ByteLength', () => {
  it('matches TextEncoder for ASCII, two-, three- and four-byte characters and lone surrogates', () => {
    const samples = ['', 'abc', 'é', 'ü€', '日本語', '😀', 'a😀b', '\ud800', 'x\udc00y', '\ud83d', '\ud83dx', '🏳️‍🌈', 'Ωmega'.repeat(7)];
    for (const sample of samples) expect(utf8ByteLength(sample), JSON.stringify(sample)).toBe(new TextEncoder().encode(sample).byteLength);
  });

  it('counts bytes, not characters, against the 256 KiB capture ceiling', () => {
    expect(isCaptureTextWithinLimit('a'.repeat(CAPTURE_TEXT_MAX_BYTES))).toBe(true);
    expect(isCaptureTextWithinLimit('a'.repeat(CAPTURE_TEXT_MAX_BYTES + 1))).toBe(false);
    // 131,072 two-byte characters are exactly the ceiling; one more is over, though both are far fewer than 262,144 characters.
    expect(isCaptureTextWithinLimit('é'.repeat(CAPTURE_TEXT_MAX_BYTES / 2))).toBe(true);
    expect(isCaptureTextWithinLimit('é'.repeat(CAPTURE_TEXT_MAX_BYTES / 2 + 1))).toBe(false);
    expect(isCaptureTextWithinLimit('😀'.repeat(CAPTURE_TEXT_MAX_BYTES / 4 + 1))).toBe(false);
  });
});
