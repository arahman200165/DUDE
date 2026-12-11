/**
 * What a pasted, dropped or picked image file must be before the host uploads it as an attachment and inserts an `image` node (PD-223, PD-236). Pure and DOM-free: it reads
 * the bytes of the file's header, never decodes the picture.
 *
 * The limits are the PD-236 image limits (amended by the 2026-12-10 spike): 10,000 px per side, 40 megapixels and 50 MiB, checked from the raw PNG, JPEG, GIF or WebP header
 * before anything decodes the picture. The file's own declared type is only a hint: the header decides, and a file whose header says another raster type than its name or its
 * `type` is still accepted as the type its bytes are. SVG is NOT a raster image here (it can carry script), so it is refused for the paste, the drop and the picker, and a
 * linked-image upgrade never turns a link to one into an `image` node.
 */
export const IMAGE_FILE_MAX_BYTES = 50 * 1024 * 1024;
export const IMAGE_FILE_MAX_SIDE = 10_000;
export const IMAGE_FILE_MAX_PIXELS = 40_000_000;
/** The raster types the editor inserts. */
export const IMAGE_FILE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** The `accept` attribute of the file picker. */
export const IMAGE_FILE_ACCEPT = IMAGE_FILE_TYPES.join(',');
/** How many leading bytes `validateImageFile` needs to find the dimensions (a JPEG's frame header can sit behind large metadata segments). */
export const IMAGE_HEADER_BYTES = 2 * 1024 * 1024;

export type ImageFileProblem = 'empty' | 'too-large' | 'type' | 'unreadable' | 'dimensions';

export interface ImageHeader {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  readonly width: number;
  readonly height: number;
}

export type ImageFileCheck =
  | { readonly ok: true; readonly header: ImageHeader; readonly alt: string }
  | { readonly ok: false; readonly problem: ImageFileProblem; readonly message: string };

const u16be = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
const u16le = (b: Uint8Array, at: number): number => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, at: number): number => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16);
const u32be = (b: Uint8Array, at: number): number => ((b[at] ?? 0) * 0x1000000) + (((b[at + 1] ?? 0) << 16) | ((b[at + 2] ?? 0) << 8) | (b[at + 3] ?? 0));
const ascii = (b: Uint8Array, at: number, text: string): boolean => [...text].every((ch, i) => b[at + i] === ch.charCodeAt(0));

/** The type and pixel size a PNG, JPEG, GIF or WebP header declares, or null when the bytes are none of them or the header is cut short. */
export function sniffImageHeader(bytes: Uint8Array): ImageHeader | null {
  if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(bytes, 1, 'PNG') && ascii(bytes, 12, 'IHDR')) {
    return { mediaType: 'image/png', width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (bytes.length >= 10 && (ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a'))) {
    return { mediaType: 'image/gif', width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }
  if (bytes.length >= 21 && ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return sniffWebp(bytes);
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) return sniffJpeg(bytes);
  return null;
}

function sniffWebp(bytes: Uint8Array): ImageHeader | null {
  const chunk = (name: string): boolean => ascii(bytes, 12, name);
  if (chunk('VP8X') && bytes.length >= 30) return { mediaType: 'image/webp', width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
  if (chunk('VP8L') && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits = (bytes[21] ?? 0) | ((bytes[22] ?? 0) << 8) | ((bytes[23] ?? 0) << 16) | ((bytes[24] ?? 0) * 0x1000000);
    return { mediaType: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk('VP8 ') && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return { mediaType: 'image/webp', width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
  }
  return null;
}

/** Walks the marker segments to the first start-of-frame (baseline, extended, progressive, lossless: any SOFn but DHT, JPG and DAC). */
function sniffJpeg(bytes: Uint8Array): ImageHeader | null {
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    let marker = bytes[at + 1] ?? 0;
    while (marker === 0xff && at + 2 < bytes.length) {
      at++;
      marker = bytes[at + 1] ?? 0;
    }
    // Markers without a length: standalone (TEM, RSTn, SOI, EOI).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      at += 2;
      continue;
    }
    const length = u16be(bytes, at + 2);
    if (length < 2) return null;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (at + 9 > bytes.length) return null;
      return { mediaType: 'image/jpeg', height: u16be(bytes, at + 5), width: u16be(bytes, at + 7) };
    }
    if (marker === 0xda) return null; // start of scan with no frame header before it
    at += 2 + length;
  }
  return null;
}

/** `Holiday photo.final.PNG` becomes `Holiday photo.final`: the alt text a new image starts with. */
export function imageAltFromName(name: string): string {
  const base = name.replace(/^.*[\\/]/, '').trim();
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return stem.trim().slice(0, 1000);
}

/**
 * Checks one file by its size and leading bytes. `bytes` is the file's first `IMAGE_HEADER_BYTES` (or the whole file when smaller). The file's `type` must be one of the raster
 * types (a missing type is allowed when the bytes are a raster header: pasted screenshots on some hosts carry none) and the header must agree that it is a raster picture
 * within the limits.
 */
export function validateImageFile(file: { readonly name: string; readonly size: number; readonly type: string }, bytes: Uint8Array): ImageFileCheck {
  const name = file.name === '' ? 'That image' : file.name;
  if (file.size <= 0) return { ok: false, problem: 'empty', message: `${name} is empty.` };
  if (file.size > IMAGE_FILE_MAX_BYTES) return { ok: false, problem: 'too-large', message: `${name} is larger than 50 MiB, the most an image in a note can be.` };
  const type = file.type.toLowerCase();
  if (type !== '' && !IMAGE_FILE_TYPES.includes(type)) return { ok: false, problem: 'type', message: `${name} is not a PNG, JPEG, GIF or WebP image.` };
  const header = sniffImageHeader(bytes);
  if (header === null) return { ok: false, problem: type === '' ? 'type' : 'unreadable', message: `${name} is not a PNG, JPEG, GIF or WebP image, or its header cannot be read.` };
  if (header.width < 1 || header.height < 1) return { ok: false, problem: 'unreadable', message: `${name} does not say how big the picture is.` };
  if (header.width > IMAGE_FILE_MAX_SIDE || header.height > IMAGE_FILE_MAX_SIDE || header.width * header.height > IMAGE_FILE_MAX_PIXELS) {
    return { ok: false, problem: 'dimensions', message: `${name} is ${header.width} x ${header.height} pixels; an image in a note can be at most 10,000 pixels a side and 40 megapixels.` };
  }
  return { ok: true, header, alt: imageAltFromName(file.name) };
}
