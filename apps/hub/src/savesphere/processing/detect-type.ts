/**
 * Magic-byte type detection for the text-extraction processors (32-SS3, Milestone 917, PD-198). It decides WHICH extractor an original goes to from the first bytes (and, only to tell kinds of
 * text apart, the file name's extension); the media type the uploader declared is never an input, because a declared type is the one thing a hostile sender controls. It reads at most
 * `DETECT_SNIFF_BYTES` and never parses anything, so it is safe to run in the Hub process.
 *
 * Outcomes (closed):
 * - `{ kind: 'pdf' | 'html' | 'eml' | 'markdown' | 'text' | 'code' }`: has extractable text. `language` is the extension of a `code` file; `encoding` how to read the bytes of a text kind.
 * - `{ kind: 'no-text', media }`: an image, audio or video (and SVG, which is an image here): nothing to extract until recognition (32-SS4).
 * - `{ kind: 'unsupported', reason }`: `zip` (ZIP and everything built on it: DOCX, EPUB, JAR are refused until a dated need), `archive` (other compressed or archive containers) or `binary`.
 */
export const DETECT_SNIFF_BYTES = 8192;

export type TextKind = 'pdf' | 'html' | 'eml' | 'markdown' | 'text' | 'code';
export type NoTextMedia = 'image' | 'audio' | 'video';

export type DetectedType =
  | { kind: Exclude<TextKind, 'pdf'>; encoding: 'utf-8' | 'windows-1252'; language?: string }
  | { kind: 'pdf' }
  | { kind: 'no-text'; media: NoTextMedia }
  | { kind: 'unsupported'; reason: 'zip' | 'archive' | 'binary' };

const startsWith = (bytes: Uint8Array, at: number, signature: readonly number[]): boolean => signature.every((value, index) => bytes[at + index] === value);
const ascii = (bytes: Uint8Array, at: number, length: number): string => {
  let out = '';
  for (let i = at; i < Math.min(bytes.length, at + length); i += 1) out += String.fromCharCode(bytes[i]!);
  return out;
};

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown', 'mdown', 'mkd']);
const HTML_EXTENSIONS: ReadonlySet<string> = new Set(['html', 'htm', 'xhtml']);
const PLAIN_EXTENSIONS: ReadonlySet<string> = new Set(['txt', 'text', 'log', 'csv', 'tsv']);
const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rs', 'go', 'java', 'kt', 'kts', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'rb', 'php', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql',
  'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'css', 'scss', 'sass', 'less', 'swift', 'dart', 'lua', 'pl', 'r', 'scala', 'vue', 'svelte', 'graphql', 'proto',
  'gradle', 'tf', 'dockerfile', 'makefile', 'mk', 'ex', 'exs', 'erl', 'hs', 'clj', 'groovy', 'vb', 'asm',
]);

/** The lower-case extension of a file name (no dot), or `''`. A leading dot alone (`.gitignore`) is a name, not an extension. */
export function extensionOf(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? '').toLowerCase();
  if (base === 'dockerfile' || base === 'makefile') return base;
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1);
}

/** Containers and media recognised by their first bytes. Returns undefined when the bytes are not one of them. */
function binarySignature(bytes: Uint8Array): DetectedType | undefined {
  if (startsWith(bytes, 0, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, 0, [0x50, 0x4b, 0x05, 0x06]) || startsWith(bytes, 0, [0x50, 0x4b, 0x07, 0x08])) return { kind: 'unsupported', reason: 'zip' };
  if (startsWith(bytes, 0, [0x1f, 0x8b]) || startsWith(bytes, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) || ascii(bytes, 0, 4) === 'Rar!' || ascii(bytes, 0, 3) === 'BZh'
    || startsWith(bytes, 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]) || startsWith(bytes, 0, [0x28, 0xb5, 0x2f, 0xfd]) || ascii(bytes, 257, 5) === 'ustar') return { kind: 'unsupported', reason: 'archive' };
  // Images.
  if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47]) || startsWith(bytes, 0, [0xff, 0xd8, 0xff]) || /^GIF8[79]a/.test(ascii(bytes, 0, 6)) || ascii(bytes, 0, 4) === '8BPS'
    || startsWith(bytes, 0, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, 0, [0x4d, 0x4d, 0x00, 0x2a]) || startsWith(bytes, 0, [0x00, 0x00, 0x01, 0x00])
    || (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP')) return { kind: 'no-text', media: 'image' };
  // BMP: "BM", four zero reserved bytes and a known DIB header size (so a text file that starts with "BM" is not one).
  if (ascii(bytes, 0, 2) === 'BM' && bytes[6] === 0 && bytes[7] === 0 && bytes[8] === 0 && bytes[9] === 0 && [12, 40, 52, 56, 108, 124].includes(bytes[14] ?? -1)) return { kind: 'no-text', media: 'image' };
  // ISO base media (HEIC, AVIF, MP4, MOV, M4A, 3GP): the brand after "ftyp" says which.
  if (ascii(bytes, 4, 4) === 'ftyp') {
    const brand = ascii(bytes, 8, 4);
    if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif|avis)$/.test(brand)) return { kind: 'no-text', media: 'image' };
    if (/^(M4A |M4B |F4A )$/.test(brand)) return { kind: 'no-text', media: 'audio' };
    return { kind: 'no-text', media: 'video' };
  }
  // Audio.
  if (ascii(bytes, 0, 3) === 'ID3' || ascii(bytes, 0, 4) === 'fLaC' || ascii(bytes, 0, 4) === 'MThd' || (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WAVE')
    || (ascii(bytes, 0, 4) === 'FORM' && /^AIF[FC]$/.test(ascii(bytes, 8, 4))) || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return { kind: 'no-text', media: 'audio' };
  if (ascii(bytes, 0, 4) === 'OggS') return { kind: 'no-text', media: 'audio' };
  // Video.
  if (startsWith(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3]) || ascii(bytes, 0, 3) === 'FLV' || startsWith(bytes, 0, [0x00, 0x00, 0x01, 0xba]) || startsWith(bytes, 0, [0x30, 0x26, 0xb2, 0x75])
    || (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'AVI ')) return { kind: 'no-text', media: 'video' };
  // Executables and other known binaries.
  if (startsWith(bytes, 0, [0x7f, 0x45, 0x4c, 0x46]) || startsWith(bytes, 0, [0xca, 0xfe, 0xba, 0xbe]) || startsWith(bytes, 0, [0xd0, 0xcf, 0x11, 0xe0])) return { kind: 'unsupported', reason: 'binary' };
  return undefined;
}

/** `utf-8` for valid UTF-8 (a multi-byte character cut by the end of the sniffed window is allowed), `windows-1252` for text-like bytes that are not, undefined for binary. */
function textEncodingOf(bytes: Uint8Array, truncated: boolean): 'utf-8' | 'windows-1252' | undefined {
  let controls = 0;
  for (const byte of bytes) {
    if (byte === 0) return undefined;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c && byte !== 0x1b) controls += 1;
  }
  if (controls > 0) return undefined;
  const window = truncated ? bytes.subarray(0, Math.max(0, bytes.length - 3)) : bytes;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(window);
    return 'utf-8';
  } catch {
    return 'windows-1252';
  }
}

const EML_HEADER = /^(?:Received|Return-Path|Delivered-To|MIME-Version|Message-ID|Date|From|To|Subject|X-[\w-]+): /i;

/** A raw message: a header block of `Name: value` lines (or folded continuations) holding a `Subject:`, `From:` or `Message-ID:` header, before the first blank line. */
function looksLikeEml(text: string): boolean {
  const head = text.replace(/^\uFEFF/, '');
  if (!EML_HEADER.test(head)) return false;
  const block = head.split(/\r?\n\r?\n/, 1)[0]!.split(/\r?\n/);
  let headers = 0;
  let key = false;
  for (const line of block) {
    if (/^[ \t]/.test(line)) continue;
    if (!/^[A-Za-z][\w-]*:/.test(line)) return false;
    headers += 1;
    if (/^(?:Subject|From|Message-ID|MIME-Version):/i.test(line)) key = true;
  }
  return headers >= 2 && key;
}

/** Detects the type of an original from its first bytes (`head`, at most `DETECT_SNIFF_BYTES`, plus whether the file is longer) and its file name. */
export function detectContentType(head: Uint8Array, name: string, fileIsLonger = false): DetectedType {
  const sniffed = head.length > DETECT_SNIFF_BYTES ? head.subarray(0, DETECT_SNIFF_BYTES) : head;
  const truncated = fileIsLonger || head.length > DETECT_SNIFF_BYTES;
  // A PDF may have a few junk bytes before its header (Acrobat accepts 1024).
  if (ascii(sniffed, 0, 1024).includes('%PDF-')) return { kind: 'pdf' };
  const binary = binarySignature(sniffed);
  if (binary !== undefined) return binary;
  const encoding = textEncodingOf(sniffed, truncated);
  if (encoding === undefined) return { kind: 'unsupported', reason: 'binary' };
  const text = new TextDecoder(encoding).decode(sniffed);
  const ext = extensionOf(name);
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  if (ext === 'svg' || (/^<\?xml[\s\S]{0,400}?<svg[\s>]/i.test(trimmed) || /^<svg[\s>]/i.test(trimmed))) return { kind: 'no-text', media: 'image' };
  if (HTML_EXTENSIONS.has(ext) || /^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) return { kind: 'html', encoding };
  if (ext === 'eml' || looksLikeEml(text)) return { kind: 'eml', encoding };
  if (MARKDOWN_EXTENSIONS.has(ext)) return { kind: 'markdown', encoding };
  if (CODE_EXTENSIONS.has(ext)) return { kind: 'code', encoding, language: ext };
  if (PLAIN_EXTENSIONS.has(ext)) return { kind: 'text', encoding };
  if (/^#!\s*\/[^\n]*(?:sh|bash|zsh|python\d?|node|ruby|perl|php)\b/.test(trimmed) || /^#!\s*\/usr\/bin\/env\s+\S+/.test(trimmed)) return { kind: 'code', encoding };
  return { kind: 'text', encoding };
}
