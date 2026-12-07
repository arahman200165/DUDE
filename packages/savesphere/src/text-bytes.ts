import { CAPTURE_TEXT_MAX_BYTES } from './limits.js';

/**
 * The UTF-8 length of a string in bytes, without allocating the encoded copy (a lone surrogate counts as the three bytes of U+FFFD, like `TextEncoder`). A schema `maxLength`
 * counts UTF-16 code units, which can be a quarter of the bytes, so a byte ceiling (`CAPTURE_TEXT_MAX_BYTES`) is checked with this after parsing.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** Whether captured text is within the 256 KiB (UTF-8 bytes) of PD-184. */
export const isCaptureTextWithinLimit = (text: string): boolean => utf8ByteLength(text) <= CAPTURE_TEXT_MAX_BYTES;
