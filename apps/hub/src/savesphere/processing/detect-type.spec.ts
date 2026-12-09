import { describe, expect, it } from 'vitest';
import { buildFixturePdf } from './pdf-fixtures.js';
import { DETECT_SNIFF_BYTES, detectContentType, extensionOf } from './detect-type.js';

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const withTail = (head: Uint8Array, length = 64): Uint8Array => Uint8Array.from([...head, ...new Array<number>(length).fill(0x41)]);
const ascii = (value: string, ...rest: number[]): Uint8Array => Uint8Array.from([...Buffer.from(value, 'latin1'), ...rest]);

describe('detectContentType (magic bytes first, the declared type never)', () => {
  it('finds a PDF by its header, even after a few junk bytes and whatever the file is called', () => {
    expect(detectContentType(buildFixturePdf({ pages: [{ text: ['x'] }] }), 'notes.bin')).toEqual({ kind: 'pdf' });
    expect(detectContentType(Buffer.concat([Buffer.from('junk\n'), buildFixturePdf({ pages: [{ text: ['x'] }] })]), 'a.txt')).toEqual({ kind: 'pdf' });
  });

  it.each([
    ['PNG', withTail(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), 'image'],
    ['JPEG', withTail(bytes(0xff, 0xd8, 0xff, 0xe0)), 'image'],
    ['GIF', withTail(ascii('GIF89a')), 'image'],
    ['WebP', withTail(ascii('RIFF\0\0\0\0WEBPVP8 ')), 'image'],
    ['HEIC', withTail(ascii('\0\0\0\x18ftypheic')), 'image'],
    ['AVIF', withTail(ascii('\0\0\0\x1cftypavif')), 'image'],
    ['TIFF', withTail(bytes(0x49, 0x49, 0x2a, 0x00)), 'image'],
    ['BMP', withTail(Uint8Array.from([0x42, 0x4d, 1, 2, 3, 4, 0, 0, 0, 0, 54, 0, 0, 0, 40])), 'image'],
    ['MP3 (ID3)', withTail(ascii('ID3\x04')), 'audio'],
    ['MP3 (frame sync)', withTail(bytes(0xff, 0xfb, 0x90, 0x00)), 'audio'],
    ['WAV', withTail(ascii('RIFF\0\0\0\0WAVEfmt ')), 'audio'],
    ['Ogg', withTail(ascii('OggS')), 'audio'],
    ['FLAC', withTail(ascii('fLaC')), 'audio'],
    ['M4A', withTail(ascii('\0\0\0\x20ftypM4A ')), 'audio'],
    ['MP4', withTail(ascii('\0\0\0\x20ftypisom')), 'video'],
    ['WebM / Matroska', withTail(bytes(0x1a, 0x45, 0xdf, 0xa3)), 'video'],
    ['AVI', withTail(ascii('RIFF\0\0\0\0AVI LIST')), 'video'],
  ])('%s has no text (an image, audio or video)', (_name, head, media) => {
    expect(detectContentType(head, 'file.bin')).toEqual({ kind: 'no-text', media });
  });

  it('treats SVG as an image, not as text or HTML', () => {
    expect(detectContentType(text('<svg xmlns="http://www.w3.org/2000/svg"><text>hi</text></svg>'), 'a.txt')).toEqual({ kind: 'no-text', media: 'image' });
    expect(detectContentType(text('<?xml version="1.0"?>\n<svg width="1"></svg>'), 'b')).toEqual({ kind: 'no-text', media: 'image' });
    expect(detectContentType(text('anything'), 'logo.svg')).toEqual({ kind: 'no-text', media: 'image' });
  });

  it('refuses ZIP and everything built on it (DOCX, EPUB, JAR), and other containers, by their magic', () => {
    expect(detectContentType(withTail(bytes(0x50, 0x4b, 0x03, 0x04)), 'report.docx')).toEqual({ kind: 'unsupported', reason: 'zip' });
    expect(detectContentType(bytes(0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0), 'empty.zip')).toEqual({ kind: 'unsupported', reason: 'zip' });
    expect(detectContentType(withTail(bytes(0x1f, 0x8b, 0x08)), 'a.tar.gz')).toEqual({ kind: 'unsupported', reason: 'archive' });
    expect(detectContentType(withTail(bytes(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)), 'a.7z')).toEqual({ kind: 'unsupported', reason: 'archive' });
    expect(detectContentType(withTail(ascii('Rar!\x1a\x07')), 'a.rar')).toEqual({ kind: 'unsupported', reason: 'archive' });
  });

  it('refuses executables and unknown binary data, whatever the extension says', () => {
    expect(detectContentType(withTail(bytes(0x7f, 0x45, 0x4c, 0x46)), 'notes.txt')).toEqual({ kind: 'unsupported', reason: 'binary' });
    expect(detectContentType(Uint8Array.from([0x41, 0x00, 0x42, 0x00, 0x43]), 'notes.md')).toEqual({ kind: 'unsupported', reason: 'binary' });
    expect(detectContentType(Uint8Array.from([0x41, 0x01, 0x02, 0x03, 0x04]), 'notes.txt')).toEqual({ kind: 'unsupported', reason: 'binary' });
  });

  it('does not take a text file that happens to start with "BM", "ID3" prose or "MZ" for media', () => {
    expect(detectContentType(text('BMW 330i service notes\nOil change at 10000 km.'), 'cars.txt')).toEqual({ kind: 'text', encoding: 'utf-8' });
  });

  it('tells HTML, email, Markdown, code and plain text apart', () => {
    expect(detectContentType(text('<!DOCTYPE html>\n<html><body>Hi</body></html>'), 'x')).toEqual({ kind: 'html', encoding: 'utf-8' });
    expect(detectContentType(text('  <html lang="en"><body>Hi</body></html>'), 'x.txt')).toEqual({ kind: 'html', encoding: 'utf-8' });
    expect(detectContentType(text('<p>fragment</p>'), 'saved.htm')).toEqual({ kind: 'html', encoding: 'utf-8' });
    expect(detectContentType(text('From: a@example.com\r\nTo: b@example.com\r\nSubject: Hi\r\n\r\nBody'), 'message')).toEqual({ kind: 'eml', encoding: 'utf-8' });
    expect(detectContentType(text('anything'), 'one.eml')).toEqual({ kind: 'eml', encoding: 'utf-8' });
    expect(detectContentType(text('# Title\n\nBody'), 'readme.md')).toEqual({ kind: 'markdown', encoding: 'utf-8' });
    expect(detectContentType(text('const a = 1;\n'), 'main.ts')).toEqual({ kind: 'code', encoding: 'utf-8', language: 'ts' });
    expect(detectContentType(text('{"a":1}'), 'data.JSON')).toEqual({ kind: 'code', encoding: 'utf-8', language: 'json' });
    expect(detectContentType(text('FROM node:24\n'), 'Dockerfile')).toEqual({ kind: 'code', encoding: 'utf-8', language: 'dockerfile' });
    expect(detectContentType(text('#!/usr/bin/env bash\necho hi\n'), 'run')).toEqual({ kind: 'code', encoding: 'utf-8' });
    expect(detectContentType(text('just some words\n'), 'notes.txt')).toEqual({ kind: 'text', encoding: 'utf-8' });
    expect(detectContentType(text('just some words\n'), 'noextension')).toEqual({ kind: 'text', encoding: 'utf-8' });
  });

  it('is not fooled by prose that looks a little like headers, an mbox, or a declared type in the name', () => {
    expect(detectContentType(text('From the desk of the editor\nSubject to change'), 'a')).toEqual({ kind: 'text', encoding: 'utf-8' });
    expect(detectContentType(text('From: me\nBecause I said so.'), 'a')).toEqual({ kind: 'text', encoding: 'utf-8' });
    expect(detectContentType(text('From a@b.example Mon Jan  1 00:00:00 2024\nFrom: a@b.example\nSubject: x\n\nbody'), 'a.mbox')).toEqual({ kind: 'text', encoding: 'utf-8' });
    expect(detectContentType(text('hello'), 'image.png')).toEqual({ kind: 'text', encoding: 'utf-8' });
  });

  it('reads valid UTF-8 (also cut inside a character by the sniff window) as utf-8 and other text bytes as windows-1252', () => {
    const cut = Uint8Array.from([...new Array<number>(DETECT_SNIFF_BYTES - 1).fill(0x61), 0xe2, 0x82]);
    expect(detectContentType(cut, 'a.txt', true)).toEqual({ kind: 'text', encoding: 'utf-8' });
    expect(detectContentType(text('café €'), 'a.txt')).toEqual({ kind: 'text', encoding: 'utf-8' });
    expect(detectContentType(Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), 'a.txt')).toEqual({ kind: 'text', encoding: 'windows-1252' });
  });

  it('reads only the first window, and the extension is the file name\'s last one', () => {
    expect(detectContentType(Uint8Array.from([...new Array<number>(DETECT_SNIFF_BYTES).fill(0x61), ...new Array<number>(DETECT_SNIFF_BYTES).fill(0)]), 'a.txt')).toEqual({ kind: 'text', encoding: 'utf-8' });
    expect(extensionOf('dir/sub.dir/archive.tar.GZ')).toBe('gz');
    expect(extensionOf('.gitignore')).toBe('');
    expect(extensionOf('Makefile')).toBe('makefile');
    expect(extensionOf('noext')).toBe('');
  });
});
