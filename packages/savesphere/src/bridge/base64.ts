/**
 * Hand-written base64 for the editor bridge. React Native (Hermes) has no `Buffer` and the portable core takes no dependency, so the
 * bridge encodes and decodes its own bytes. Standard alphabet, `=` padding, no line breaks: the same text `lib0/buffer` and `Buffer`
 * produce, which the editor package's spec asserts against both.
 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < ALPHABET.length; i++) table[ALPHABET.charCodeAt(i)] = i;
  return table;
})();

/** Characters of the base64 text for `bytes` input bytes. */
export const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4;

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const CHUNK = 3 * 8192;
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(bytes.length, start + CHUNK);
    let out = '';
    let i = start;
    for (; i + 2 < end; i += 3) {
      const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
      out += ALPHABET[(n >> 18) & 63]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]! + ALPHABET[n & 63]!;
    }
    if (i < end) {
      const rest = end - i;
      const n = (bytes[i]! << 16) | (rest === 2 ? bytes[i + 1]! << 8 : 0);
      out += ALPHABET[(n >> 18) & 63]! + ALPHABET[(n >> 12) & 63]! + (rest === 2 ? ALPHABET[(n >> 6) & 63]! : '=') + '=';
    }
    parts.push(out);
  }
  return parts.join('');
}

/** Decodes canonical base64 (length a multiple of four, at most two `=` at the end). Throws on anything else. */
export function base64ToBytes(text: string): Uint8Array {
  if (text.length % 4 !== 0) throw new Error('Base64 text must be a multiple of four characters.');
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let o = 0;
  const value = (index: number): number => {
    const code = text.charCodeAt(index);
    const v = code < 128 ? LOOKUP[code]! : -1;
    if (v < 0) throw new Error('Base64 text holds a character outside the alphabet.');
    return v;
  };
  for (let i = 0; i < text.length; i += 4) {
    const last = i + 4 === text.length;
    const a = value(i);
    const b = value(i + 1);
    const c = last && padding === 2 ? 0 : value(i + 2);
    const d = last && padding >= 1 ? 0 : value(i + 3);
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    out[o++] = (n >> 16) & 255;
    if (!(last && padding === 2)) out[o++] = (n >> 8) & 255;
    if (!(last && padding >= 1)) out[o++] = n & 255;
  }
  return out;
}
