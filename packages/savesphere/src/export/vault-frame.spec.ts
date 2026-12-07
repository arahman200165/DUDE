import { describe, expect, it } from 'vitest';
import { EXPORT_VAULT_NONCE_BYTES, EXPORT_VAULT_TAG_BYTES, exportVaultFrameAad, frameBytes, splitVaultFrames } from './vault-frame.js';

const frame = (n: number): Uint8Array => new Uint8Array(EXPORT_VAULT_NONCE_BYTES + EXPORT_VAULT_TAG_BYTES + n).fill(n + 1);

describe('vault frames', () => {
  it('splits a clean sequence of frames', () => {
    const a = frame(3);
    const b = frame(10);
    const whole = new Uint8Array([...frameBytes(a), ...frameBytes(b)]);
    expect(splitVaultFrames(whole)).toEqual([a, b]);
  });

  it('refuses truncation, a short or oversized length and an empty part', () => {
    const whole = frameBytes(frame(5));
    expect(splitVaultFrames(whole.subarray(0, whole.length - 1))).toBeNull();
    expect(splitVaultFrames(whole.subarray(0, 3))).toBeNull();
    expect(splitVaultFrames(new Uint8Array())).toBeNull();
    expect(splitVaultFrames(new Uint8Array([0, 0, 0, 5, 1, 2, 3, 4, 5]))).toBeNull();
    expect(splitVaultFrames(new Uint8Array([0xff, 0xff, 0xff, 0xff, 1]))).toBeNull();
  });

  it('binds the export, index and final flag into the associated data', () => {
    const text = (aad: Uint8Array): string => new TextDecoder().decode(aad);
    expect(text(exportVaultFrameAad('e1', 0, false))).toBe('savesphere-export-vault/v1|e1|0|0');
    expect(text(exportVaultFrameAad('e1', 4, true))).toBe('savesphere-export-vault/v1|e1|4|1');
    expect(text(exportVaultFrameAad('e1', 1, false))).not.toBe(text(exportVaultFrameAad('e2', 1, false)));
  });
});
