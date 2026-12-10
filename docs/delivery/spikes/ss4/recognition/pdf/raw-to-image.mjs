// Pure-JS encoders for pdf.js decoded pixels (no canvas): binary PPM (Leptonica reads it), 24-bit BMP (WIC reads it) and PNG (node:zlib).
import { deflateSync } from 'node:zlib';
export function rgbaOrRgbTo24(img) { // kind 1 = GRAYSCALE_1BPP, 2 = RGB_24BPP, 3 = RGBA_32BPP
  if (img.kind === 2) return img.data;
  if (img.kind === 3) { const out = new Uint8Array(img.width * img.height * 3); for (let i = 0, j = 0; i < img.data.length; i += 4) { out[j++] = img.data[i]; out[j++] = img.data[i + 1]; out[j++] = img.data[i + 2]; } return out; }
  throw new Error('unsupported kind ' + img.kind);
}
export const toPpm = (w, h, rgb) => Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`), Buffer.from(rgb.buffer, rgb.byteOffset, rgb.length)]);
export function toBmp(w, h, rgb) {
  const row = (w * 3 + 3) & ~3, size = 54 + row * h, b = Buffer.alloc(size);
  b.write('BM', 0); b.writeUInt32LE(size, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14); b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28); b.writeUInt32LE(row * h, 34);
  for (let y = 0; y < h; y++) { let o = 54 + (h - 1 - y) * row; for (let x = 0; x < w; x++) { const s = (y * w + x) * 3; b[o++] = rgb[s + 2]; b[o++] = rgb[s + 1]; b[o++] = rgb[s]; } }
  return b;
}
const crcT = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc = (buf) => { let c = -1; for (const x of buf) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
export function toPng(w, h, rgb, level = 1) {
  const raw = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; Buffer.from(rgb.buffer, rgb.byteOffset + y * w * 3, w * 3).copy(raw, y * (w * 3 + 1) + 1); }
  const chunk = (type, data) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))]);
}
