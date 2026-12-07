import { describe, expect, it } from 'vitest';
import {
  VaultCryptoError, aadFor, constantTimeEqual, deriveRecoveryWrapKey, generateDataKey, generateRecoveryKey, generateSalt, makeKeyCheck, open, openBlob, parseRecoveryKey, seal,
  sealBlob, unwrapKey, verifyKeyCheck, wrapKey, zero, WRAP_BYTES,
} from './crypto.js';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('vault record encryption', () => {
  it('round-trips and uses a fresh nonce each time', () => {
    const key = generateDataKey();
    const aad = aadFor('body', 'item-1', 3);
    const a = seal(key, text('hunter2'), aad);
    const b = seal(key, text('hunter2'), aad);
    expect(a.nonce).not.toEqual(b.nonce);
    expect(a.ciphertext).not.toEqual(b.ciphertext);
    expect(new TextDecoder().decode(open(key, a.nonce, a.ciphertext, aad))).toBe('hunter2');
    expect(a.ciphertext.length).toBe('hunter2'.length + 16);
  });

  it('fails on a flipped ciphertext bit, a flipped nonce bit and a wrong key', () => {
    const key = generateDataKey();
    const aad = aadFor('title', 'i', 1);
    const sealed = seal(key, text('secret'), aad);
    const tampered = new Uint8Array(sealed.ciphertext);
    tampered[0]! ^= 1;
    expect(() => open(key, sealed.nonce, tampered, aad)).toThrow(VaultCryptoError);
    const nonce = new Uint8Array(sealed.nonce);
    nonce[3]! ^= 0x80;
    expect(() => open(key, nonce, sealed.ciphertext, aad)).toThrow(VaultCryptoError);
    expect(() => open(generateDataKey(), sealed.nonce, sealed.ciphertext, aad)).toThrow(VaultCryptoError);
    expect(() => open(key, sealed.nonce, new Uint8Array(4), aad)).toThrow(/malformed/);
  });

  it('binds the record to its item, revision and field: the wrong associated data never opens', () => {
    const key = generateDataKey();
    const sealed = seal(key, text('secret'), aadFor('body', 'item-1', 2));
    for (const wrong of [aadFor('body', 'item-2', 2), aadFor('body', 'item-1', 3), aadFor('title', 'item-1', 2), aadFor('wrap-primary')]) {
      expect(() => open(key, sealed.nonce, sealed.ciphertext, wrong)).toThrow(VaultCryptoError);
    }
    expect(open(key, sealed.nonce, sealed.ciphertext, aadFor('body', 'item-1', 2))).toEqual(text('secret'));
  });

  it('errors never carry a value', () => {
    const key = generateDataKey();
    const sealed = seal(key, text('PLAINTEXT-MARKER'), aadFor('body', 'i', 1));
    try { open(generateDataKey(), sealed.nonce, sealed.ciphertext, aadFor('body', 'i', 1)); } catch (error) {
      expect(String((error as Error).message) + String((error as Error).stack)).not.toMatch(/PLAINTEXT-MARKER/);
    }
  });

  it('seals a blob as nonce plus ciphertext and wraps a key in exactly WRAP_BYTES', () => {
    const wrappingKey = generateDataKey();
    const dataKey = generateDataKey();
    const wrap = wrapKey(wrappingKey, dataKey, 'wrap-primary');
    expect(wrap.length).toBe(WRAP_BYTES);
    expect(unwrapKey(wrappingKey, wrap, 'wrap-primary')).toEqual(dataKey);
    // A primary wrap is not accepted as a recovery wrap (the kind is in the associated data).
    expect(() => unwrapKey(wrappingKey, wrap, 'wrap-recovery')).toThrow(VaultCryptoError);
    expect(() => unwrapKey(generateDataKey(), wrap, 'wrap-primary')).toThrow(VaultCryptoError);
    expect(openBlob(dataKey, sealBlob(dataKey, text('x'), aadFor('key-check')), aadFor('key-check'))).toEqual(text('x'));
  });

  it('the key check accepts the data key and nothing else', () => {
    const key = generateDataKey();
    const check = makeKeyCheck(key);
    expect(verifyKeyCheck(key, check)).toBe(true);
    expect(verifyKeyCheck(generateDataKey(), check)).toBe(false);
    expect(verifyKeyCheck(key, check.subarray(0, 10))).toBe(false);
  });

  it('constantTimeEqual compares content and length, and zero wipes in place', () => {
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
    const k = generateDataKey();
    zero(k, null, undefined);
    expect([...k].every((b) => b === 0)).toBe(true);
  });
});

describe('recovery key', () => {
  it('is 40 Crockford base32 characters in ten groups of four and parses back to its secret (case, dashes and spaces ignored)', () => {
    const { display, secret } = generateRecoveryKey();
    expect(display).toMatch(/^(?:[0-9A-HJKMNP-TV-Z]{4}-){9}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(secret.length).toBe(22);
    expect(parseRecoveryKey(display)).toEqual(secret);
    expect(parseRecoveryKey(display.toLowerCase().replace(/-/g, ' '))).toEqual(secret);
    expect(parseRecoveryKey(`  ${display.replace(/-/g, '')}\n`)).toEqual(secret);
  });

  it('folds the look-alike characters the alphabet leaves out (O to 0, I and L to 1)', () => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const { display, secret } = generateRecoveryKey();
      expect(parseRecoveryKey(display.replace(/0/g, 'o').replace(/1/g, 'l'))).toEqual(secret);
    }
  });

  it('catches a mistyped character, a swapped pair, a short key and foreign text before any decryption is tried', () => {
    const { display } = generateRecoveryKey();
    const compact = display.replace(/-/g, '');
    const flipped = `${compact[0] === 'A' ? 'B' : 'A'}${compact.slice(1)}`;
    expect(parseRecoveryKey(flipped)).toBeNull();
    const chars = compact.split('');
    let i = 0;
    while (chars[i] === chars[i + 1]) i += 1;
    [chars[i], chars[i + 1]] = [chars[i + 1]!, chars[i]!];
    expect(parseRecoveryKey(chars.join(''))).toBeNull();
    expect(parseRecoveryKey(compact.slice(0, 39))).toBeNull();
    expect(parseRecoveryKey(`${compact}A`)).toBeNull();
    expect(parseRecoveryKey('')).toBeNull();
    expect(parseRecoveryKey('U'.repeat(40))).toBeNull();
    expect(parseRecoveryKey('x'.repeat(500))).toBeNull();
  });

  it('every single-character substitution is caught or yields a different secret that cannot open the wrap', () => {
    const { display, secret } = generateRecoveryKey();
    const salt = generateSalt();
    const dataKey = generateDataKey();
    const wrap = wrapKey(deriveRecoveryWrapKey(secret, salt), dataKey, 'wrap-recovery');
    const compact = display.replace(/-/g, '');
    let caught = 0;
    for (let at = 0; at < compact.length; at += 1) {
      const other = compact[at] === '2' ? '3' : '2';
      const parsed = parseRecoveryKey(`${compact.slice(0, at)}${other}${compact.slice(at + 1)}`);
      if (parsed === null) caught += 1;
      else expect(() => unwrapKey(deriveRecoveryWrapKey(parsed, salt), wrap, 'wrap-recovery')).toThrow(VaultCryptoError);
    }
    // A 24-bit checksum misses roughly one typo in 16 million: all of these 40 are caught.
    expect(caught).toBe(compact.length);
  });

  it('derives the wrap key from the secret and the salt only, and the right key opens the recovery wrap', () => {
    const { secret } = generateRecoveryKey();
    const salt = generateSalt();
    const a = deriveRecoveryWrapKey(secret, salt);
    expect(deriveRecoveryWrapKey(secret, salt)).toEqual(a);
    expect(deriveRecoveryWrapKey(secret, generateSalt())).not.toEqual(a);
    expect(deriveRecoveryWrapKey(generateRecoveryKey().secret, salt)).not.toEqual(a);
    const dataKey = generateDataKey();
    expect(unwrapKey(a, wrapKey(a, dataKey, 'wrap-recovery'), 'wrap-recovery')).toEqual(dataKey);
  });

  it('two keys are different (it is random, 176 bits)', () => {
    expect(generateRecoveryKey().display).not.toBe(generateRecoveryKey().display);
  });
});
