import { describe, expect, it, vi } from 'vitest';
import { IMAGE_FILE_MAX_BYTES } from '@dude-devtools/savesphere/image-file';
import { NOTE_ATTACH_MESSAGES, attachToNote, attachmentName, pickerTypes, type NoteAttachDeps, type PickOutcome } from './model';

const SHA = 'ab'.repeat(32);
const ascii = (text: string): number[] => [...text].map(c => c.charCodeAt(0));
const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const png = (width: number, height: number): Uint8Array => new Uint8Array([0x89, ...ascii('PNG'), 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...ascii('IHDR'), ...be32(width), ...be32(height), 8, 6, 0, 0, 0]);

function rig(overrides: Partial<NoteAttachDeps> & { picked?: PickOutcome; head?: Uint8Array } = {}) {
  const calls: string[] = [];
  const picked = overrides.picked ?? { status: 'picked', file: { uri: 'file:///cache/cat.png', name: 'Holiday cat.PNG', mime: 'image/png', size: 5000 } };
  const deps: NoteAttachDeps = {
    pick: vi.fn(async kind => { calls.push(`pick:${kind}`); return picked; }),
    readHead: vi.fn(async () => overrides.head ?? png(640, 480)),
    upload: vi.fn(async file => { calls.push(`upload:${file.name}:${file.mime}:${file.size}`); return { uploadId: 'up-1' }; }),
    addAttachment: vi.fn(async (itemId, body) => { calls.push(`add:${itemId}:${body.uploadId}:${body.role}`); return { sha256: SHA, name: body.name }; }),
    discardCopy: vi.fn(async uri => { calls.push(`discard:${uri}`); }),
    ...overrides,
  };
  return { deps, calls };
}

describe('attachToNote: Add image', () => {
  it('validates the header, uploads through the streaming transport, adopts the attachment on the open note, discards the copy and answers the alt text', async () => {
    const r = rig();
    const outcome = await attachToNote(r.deps, 'note-1', 'image');
    expect(outcome).toEqual({ ok: true, kind: 'image', sha256: SHA, name: 'Holiday cat.PNG', alt: 'Holiday cat' });
    expect(r.calls).toEqual(['pick:image', 'upload:Holiday cat.PNG:image/png:5000', `add:note-1:up-1:attachment`, 'discard:file:///cache/cat.png']);
  });

  it('stores the type the bytes have, not the one the picker claimed', async () => {
    const r = rig({ picked: { status: 'picked', file: { uri: 'file:///c/x', name: 'x.bin', mime: '', size: 900 } } });
    await attachToNote(r.deps, 'note-1', 'image');
    expect(r.deps.upload).toHaveBeenCalledWith(expect.objectContaining({ mime: 'image/png' }));
  });

  it('refuses SVG, other types and a picker type that is not a raster picture, before any upload', async () => {
    const svg = rig({ picked: { status: 'picked', file: { uri: 'file:///c/a.svg', name: 'a.svg', mime: 'image/svg+xml', size: 300 } }, head: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>') });
    expect(await attachToNote(svg.deps, 'note-1', 'image')).toMatchObject({ ok: false, cancelled: false, message: expect.stringContaining('not a PNG, JPEG, GIF or WebP image') });
    const disguised = rig({ head: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>') });
    expect(await attachToNote(disguised.deps, 'note-1', 'image')).toMatchObject({ ok: false });
    for (const r of [svg, disguised]) {
      expect(r.deps.upload).not.toHaveBeenCalled();
      expect(r.deps.addAttachment).not.toHaveBeenCalled();
      expect(r.deps.discardCopy).toHaveBeenCalled();
    }
  });

  it('applies the PD-236 limits: 50 MiB, 10,000 px a side, 40 megapixels, and an empty file', async () => {
    const big = rig({ picked: { status: 'picked', file: { uri: 'file:///c/b.png', name: 'b.png', mime: 'image/png', size: IMAGE_FILE_MAX_BYTES + 1 } } });
    expect(await attachToNote(big.deps, 'note-1', 'image')).toMatchObject({ ok: false, message: expect.stringContaining('50 MiB') });
    const wide = rig({ head: png(10_001, 10) });
    expect(await attachToNote(wide.deps, 'note-1', 'image')).toMatchObject({ ok: false, message: expect.stringContaining('10,000 pixels') });
    const pixels = rig({ head: png(8000, 6000) });
    expect(await attachToNote(pixels.deps, 'note-1', 'image')).toMatchObject({ ok: false });
    const empty = rig({ picked: { status: 'picked', file: { uri: 'file:///c/e.png', name: 'e.png', mime: 'image/png', size: 0 } } });
    expect(await attachToNote(empty.deps, 'note-1', 'image')).toEqual({ ok: false, cancelled: false, message: NOTE_ATTACH_MESSAGES.empty });
    const exactly = rig({ picked: { status: 'picked', file: { uri: 'file:///c/o.png', name: 'o.png', mime: 'image/png', size: IMAGE_FILE_MAX_BYTES } } });
    expect(await attachToNote(exactly.deps, 'note-1', 'image')).toMatchObject({ ok: true });
    for (const r of [big, wide, pixels, empty]) expect(r.deps.upload).not.toHaveBeenCalled();
  });

  it('reads only the header bytes it needs', async () => {
    const r = rig({ picked: { status: 'picked', file: { uri: 'file:///c/p.png', name: 'p.png', mime: 'image/png', size: 40 * 1024 * 1024 } } });
    await attachToNote(r.deps, 'note-1', 'image');
    expect(r.deps.readHead).toHaveBeenCalledWith('file:///c/p.png', 2 * 1024 * 1024);
    const small = rig();
    await attachToNote(small.deps, 'note-1', 'image');
    expect(small.deps.readHead).toHaveBeenCalledWith('file:///cache/cat.png', 5000);
  });

  it('says a size-less pick or an unreadable file in fixed words', async () => {
    const noSize = rig({ picked: { status: 'picked', file: { uri: 'file:///c/n.png', name: 'n.png', mime: 'image/png', size: null } } });
    expect(await attachToNote(noSize.deps, 'note-1', 'image')).toEqual({ ok: false, cancelled: false, message: NOTE_ATTACH_MESSAGES.unreadable });
    const unreadable = rig({ readHead: async () => { throw new Error('/secret/path'); } });
    expect(await attachToNote(unreadable.deps, 'note-1', 'image')).toEqual({ ok: false, cancelled: false, message: NOTE_ATTACH_MESSAGES.unreadable });
  });
});

describe('attachToNote: Add file', () => {
  const picked: PickOutcome = { status: 'picked', file: { uri: 'file:///cache/report.pdf', name: 'report.pdf', mime: 'application/pdf', size: 123_456 } };

  it('uploads any file as an attachment and reads none of its bytes', async () => {
    const r = rig({ picked });
    expect(await attachToNote(r.deps, 'note-9', 'file')).toEqual({ ok: true, kind: 'file', sha256: SHA, name: 'report.pdf', alt: '' });
    expect(r.deps.readHead).not.toHaveBeenCalled();
    expect(r.calls).toEqual(['pick:file', 'upload:report.pdf:application/pdf:123456', 'add:note-9:up-1:attachment', 'discard:file:///cache/report.pdf']);
  });

  it('falls back to octet-stream for a file with no type and to a fixed name for an empty one', async () => {
    const r = rig({ picked: { status: 'picked', file: { uri: 'file:///c/x', name: '  ', mime: '', size: 3 } } });
    await attachToNote(r.deps, 'note-1', 'file');
    expect(r.deps.upload).toHaveBeenCalledWith({ uri: 'file:///c/x', size: 3, name: 'file', mime: 'application/octet-stream' });
  });
});

describe('attachToNote: the picker and the Hub', () => {
  it('stops quietly when the owner cancels, and says so when the picker is missing', async () => {
    const cancelled = rig({ picked: { status: 'cancelled' } });
    expect(await attachToNote(cancelled.deps, 'note-1', 'image')).toEqual({ ok: false, cancelled: true, message: '' });
    expect(cancelled.deps.discardCopy).not.toHaveBeenCalled();
    const missing = rig({ picked: { status: 'unavailable' } });
    expect(await attachToNote(missing.deps, 'note-1', 'file')).toEqual({ ok: false, cancelled: false, message: NOTE_ATTACH_MESSAGES.unavailable });
    const throwing = rig({ pick: async () => { throw new Error('boom'); } });
    expect(await attachToNote(throwing.deps, 'note-1', 'file')).toMatchObject({ ok: false, message: NOTE_ATTACH_MESSAGES.unavailable });
  });

  it('maps failures to fixed sentences and never repeats an error message, and always discards the copy', async () => {
    const hub = (error: unknown) => rig({ addAttachment: async () => { throw error; } });
    const refusedByHub = hub(Object.assign(new Error('forbidden: /secret'), { status: 403 }));
    expect(await attachToNote(refusedByHub.deps, 'note-1', 'file')).toEqual({ ok: false, cancelled: false, message: NOTE_ATTACH_MESSAGES.refused });
    const offline = hub(new TypeError('Network request failed https://hub.local/x'));
    expect(await attachToNote(offline.deps, 'note-1', 'file')).toEqual({ ok: false, cancelled: false, message: NOTE_ATTACH_MESSAGES.failed });
    const unenrolled = rig({ upload: async () => { throw Object.assign(new Error('no hub'), { code: 'not-enrolled' }); } });
    expect(await attachToNote(unenrolled.deps, 'note-1', 'file')).toEqual({ ok: false, cancelled: false, message: NOTE_ATTACH_MESSAGES.notConnected });
    for (const r of [refusedByHub, offline, unenrolled]) expect(r.deps.discardCopy).toHaveBeenCalledTimes(1);
    const noDiscard = rig({ discardCopy: async () => { throw new Error('read-only cache'); } });
    expect(await attachToNote(noDiscard.deps, 'note-1', 'file')).toMatchObject({ ok: true });
  });

  it('adds to the note it was given and to no other', async () => {
    const r = rig();
    await attachToNote(r.deps, 'open-note', 'image');
    expect(r.deps.addAttachment).toHaveBeenCalledWith('open-note', expect.objectContaining({ role: 'attachment' }));
  });
});

describe('attachmentName and pickerTypes', () => {
  it('keeps a plain name, strips a path and control characters, caps at 255 and never returns empty', () => {
    expect(attachmentName('a/b\\c.png', 'x')).toBe('c.png');
    expect(attachmentName('bad\u0000name\n.png', 'x')).toBe('bad_name_.png');
    expect(attachmentName('x'.repeat(400), 'y')).toHaveLength(255);
    expect(attachmentName('   ', 'file')).toBe('file');
  });
  it('offers the four raster types for an image and anything for a file', () => {
    expect(pickerTypes('image')).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
    expect(pickerTypes('file')).toEqual(['*/*']);
  });
});
