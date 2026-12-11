import { describe, expect, it } from 'vitest';
import { IMAGE_FILE_MAX_BYTES, imageAltFromName, sniffImageHeader, validateImageFile } from './image-file.js';

const ascii = (text: string): number[] => [...text].map(c => c.charCodeAt(0));
const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number): number[] => [n & 255, (n >> 8) & 255];
const le24 = (n: number): number[] => [n & 255, (n >> 8) & 255, (n >> 16) & 255];

const png = (w: number, h: number): Uint8Array => new Uint8Array([0x89, ...ascii('PNG'), 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...ascii('IHDR'), ...be32(w), ...be32(h), 8, 6, 0, 0, 0]);
const gif = (w: number, h: number): Uint8Array => new Uint8Array([...ascii('GIF89a'), ...le16(w), ...le16(h), 0, 0, 0]);
const jpeg = (w: number, h: number, withExif = true): Uint8Array => {
  const exif = withExif ? [0xff, 0xe1, 0x01, 0x02, ...new Array(0x100).fill(0)] : [];
  return new Uint8Array([0xff, 0xd8, ...exif, 0xff, 0xc2, 0, 17, 8, (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);
};
const webpX = (w: number, h: number): Uint8Array => new Uint8Array([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8X'), 10, 0, 0, 0, 0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)]);
const webpL = (w: number, h: number): Uint8Array => {
  const bits = ((h - 1) << 14) | (w - 1);
  return new Uint8Array([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8L'), 5, 0, 0, 0, 0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255]);
};
const webpLossy = (w: number, h: number): Uint8Array =>
  new Uint8Array([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8 '), 10, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h)]);

describe('sniffImageHeader', () => {
  it('reads the size of a PNG, GIF, JPEG (behind metadata) and the three WebP forms', () => {
    expect(sniffImageHeader(png(640, 480))).toEqual({ mediaType: 'image/png', width: 640, height: 480 });
    expect(sniffImageHeader(gif(32, 16))).toEqual({ mediaType: 'image/gif', width: 32, height: 16 });
    expect(sniffImageHeader(jpeg(1920, 1080))).toEqual({ mediaType: 'image/jpeg', width: 1920, height: 1080 });
    expect(sniffImageHeader(jpeg(5, 7, false))).toEqual({ mediaType: 'image/jpeg', width: 5, height: 7 });
    expect(sniffImageHeader(webpX(300, 200))).toEqual({ mediaType: 'image/webp', width: 300, height: 200 });
    expect(sniffImageHeader(webpL(321, 123))).toEqual({ mediaType: 'image/webp', width: 321, height: 123 });
    expect(sniffImageHeader(webpLossy(64, 48))).toEqual({ mediaType: 'image/webp', width: 64, height: 48 });
  });

  it('returns null for anything else or a cut-short header', () => {
    expect(sniffImageHeader(new Uint8Array(0))).toBeNull();
    expect(sniffImageHeader(new Uint8Array(ascii('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toBeNull();
    expect(sniffImageHeader(png(1, 1).slice(0, 20))).toBeNull();
    expect(sniffImageHeader(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0]))).toBeNull();
    expect(sniffImageHeader(new Uint8Array(ascii('MZ not an image at all, just text')))).toBeNull();
  });
});

describe('validateImageFile', () => {
  const file = (name: string, type: string, size = 1000) => ({ name, type, size });

  it('accepts the four raster types and names the alt from the file', () => {
    const ok = validateImageFile(file('Whiteboard.final.png', 'image/png'), png(1280, 720));
    expect(ok).toMatchObject({ ok: true, alt: 'Whiteboard.final', header: { mediaType: 'image/png', width: 1280, height: 720 } });
    for (const [type, bytes] of [['image/jpeg', jpeg(10, 10)], ['image/gif', gif(10, 10)], ['image/webp', webpX(10, 10)]] as const) {
      expect(validateImageFile(file('x', type), bytes).ok).toBe(true);
    }
  });

  it('accepts a pasted screenshot that carries no type when its bytes are a raster header', () => {
    expect(validateImageFile(file('image.png', ''), png(10, 10)).ok).toBe(true);
    expect(validateImageFile(file('blob', ''), new Uint8Array(ascii('hello world, not an image'))).ok).toBe(false);
  });

  it('refuses empty, over 50 MiB, SVG and other types, and bytes that are not the declared kind of picture', () => {
    expect(validateImageFile(file('a.png', 'image/png', 0), png(1, 1))).toMatchObject({ ok: false, problem: 'empty' });
    expect(validateImageFile(file('a.png', 'image/png', IMAGE_FILE_MAX_BYTES + 1), png(1, 1))).toMatchObject({ ok: false, problem: 'too-large' });
    expect(validateImageFile(file('a.png', 'image/png', IMAGE_FILE_MAX_BYTES), png(1, 1)).ok).toBe(true);
    expect(validateImageFile(file('a.svg', 'image/svg+xml'), new Uint8Array(ascii('<svg/>')))).toMatchObject({ ok: false, problem: 'type' });
    expect(validateImageFile(file('a.pdf', 'application/pdf'), png(1, 1))).toMatchObject({ ok: false, problem: 'type' });
    expect(validateImageFile(file('a.png', 'image/png'), new Uint8Array(ascii('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toMatchObject({ ok: false, problem: 'unreadable' });
  });

  it('refuses a hostile size from the header alone: 10,000 px a side and 40 megapixels', () => {
    expect(validateImageFile(file('a.png', 'image/png'), png(10_000, 100)).ok).toBe(true);
    expect(validateImageFile(file('a.png', 'image/png'), png(10_001, 10))).toMatchObject({ ok: false, problem: 'dimensions' });
    expect(validateImageFile(file('a.png', 'image/png'), png(40_000, 40_000))).toMatchObject({ ok: false, problem: 'dimensions' });
    expect(validateImageFile(file('a.png', 'image/png'), png(8_000, 5_000))).toMatchObject({ ok: true });
    expect(validateImageFile(file('a.png', 'image/png'), png(8_000, 5_001))).toMatchObject({ ok: false, problem: 'dimensions' });
    expect(validateImageFile(file('a.jpg', 'image/jpeg'), jpeg(65_000, 65_000))).toMatchObject({ ok: false, problem: 'dimensions' });
    expect(validateImageFile(file('a.png', 'image/png'), png(0, 10))).toMatchObject({ ok: false, problem: 'unreadable' });
  });
});

describe('imageAltFromName', () => {
  it('drops the folder and the last extension only', () => {
    expect(imageAltFromName('C:\\pics\\Holiday photo.final.PNG')).toBe('Holiday photo.final');
    expect(imageAltFromName('.hidden')).toBe('.hidden');
    expect(imageAltFromName('noext')).toBe('noext');
    expect(imageAltFromName('')).toBe('');
    expect(imageAltFromName('x'.repeat(2000) + '.png')).toHaveLength(1000);
  });
});
