import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SaveSphereAttachment } from '@dude-devtools/contracts/hub';
import { SAVESPHERE_IMAGE_FETCH, SaveSphereImages } from './savesphere-images.service';
import { SaveSphereError } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';
import { SaveSphereStore } from './savesphere.store';

const SHA = 'a'.repeat(64);
const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const pngBytes = (w: number, h: number): Uint8Array<ArrayBuffer> => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...be32(w), ...be32(h), 8, 6, 0, 0, 0]);
const attachment = (over: Partial<SaveSphereAttachment> = {}): SaveSphereAttachment =>
  ({ id: 'att1', itemId: 'n1', name: 'shot.png', mediaType: 'image/png', size: 100, sha256: SHA, role: 'attachment', trashedAt: null, revision: 1, createdAt: '2026-12-10T00:00:00.000Z', ...over }) as SaveSphereAttachment;

interface Rig {
  images: SaveSphereImages;
  port: { uploadFile: ReturnType<typeof vi.fn>; addAttachment: ReturnType<typeof vi.fn>; listAttachments: ReturnType<typeof vi.fn>; replica?: unknown };
  adopt: ReturnType<typeof vi.fn>;
  fetcher: ReturnType<typeof vi.fn>;
}

function setup(options: { canUpload?: boolean; replica?: unknown; fetcher?: ReturnType<typeof vi.fn> } = {}): Rig {
  const port = {
    uploadFile: vi.fn(async () => ({ uploadId: 'u1', sha256: SHA, size: 10 })),
    addAttachment: vi.fn(async () => attachment()),
    listAttachments: vi.fn(async () => ({ attachments: [attachment()] })),
    ...(options.replica === undefined ? {} : { replica: options.replica }),
  };
  const adopt = vi.fn();
  const fetcher = options.fetcher ?? reply(new Blob([pngBytes(4, 4)]));
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      { provide: SAVESPHERE, useValue: port },
      { provide: SaveSphereStore, useValue: { canUploadFiles: options.canUpload ?? true, adoptAttachment: adopt } },
      { provide: SAVESPHERE_IMAGE_FETCH, useValue: fetcher },
    ],
  });
  return { images: TestBed.inject(SaveSphereImages), port, adopt, fetcher };
}

// Not a `Response`: the test DOM's Blob is not the one the runtime's Response knows.
const reply = (blob: Blob | null, status = 200): ReturnType<typeof vi.fn> => vi.fn(async () => ({ ok: status < 300, status, blob: async () => blob ?? new Blob([]) }));

const png = (w = 4, h = 4, name = 'Shot one.png', type = 'image/png'): File => new File([pngBytes(w, h) as BlobPart], name, { type });

describe('SaveSphereImages.addImage (paste, drop and picker validation)', () => {
  it('uploads, attaches to the note and answers the attachment with the file name as alt text', async () => {
    const { images, port, adopt } = setup();
    const result = await images.addImage('n1', png());
    expect(port.uploadFile).toHaveBeenCalledTimes(1);
    expect(port.addAttachment).toHaveBeenCalledWith('n1', { uploadId: 'u1' });
    expect(adopt).toHaveBeenCalledWith(attachment());
    expect(result.attachment.sha256).toBe(SHA);
    expect(result.alt).toBe('Shot one');
  });

  it('refuses a wrong type, an over-limit picture and an empty file BEFORE any upload', async () => {
    const { images, port } = setup();
    await expect(images.addImage('n1', new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' }))).rejects.toThrow(/PNG, JPEG, GIF or WebP/);
    await expect(images.addImage('n1', png(10_001, 5))).rejects.toThrow(/10,000 pixels a side/);
    await expect(images.addImage('n1', png(40_000, 40_000))).rejects.toThrow(/40 megapixels/);
    await expect(images.addImage('n1', new File([], 'e.png', { type: 'image/png' }))).rejects.toThrow(/empty/);
    await expect(images.addImage('n1', new File(['not a picture at all'], 'x.png', { type: 'image/png' }))).rejects.toThrow(/header cannot be read/);
    expect(port.uploadFile).not.toHaveBeenCalled();
  });

  it('names a screenshot that has no name, and reports a failed upload without adopting anything', async () => {
    const { images, port, adopt } = setup();
    await images.addImage('n1', png(4, 4, '', 'image/png'));
    expect((port.uploadFile.mock.calls[0] as [File])[0].name).toBe('pasted-image.png');
    port.uploadFile.mockRejectedValueOnce(new SaveSphereError('unreachable', 'The Hub could not be reached.'));
    adopt.mockClear();
    await expect(images.addImage('n1', png())).rejects.toThrow('The Hub could not be reached.');
    expect(adopt).not.toHaveBeenCalled();
  });

  it('cannot add on a host that only views (the desktop copy)', async () => {
    const { images, port } = setup({ canUpload: false });
    expect(images.canAdd).toBe(false);
    await expect(images.addImage('n1', png())).rejects.toThrow(/needs your Hub/);
    expect(port.uploadFile).not.toHaveBeenCalled();
  });
});

describe('SaveSphereImages.createUrlCache (blob loading)', () => {
  const created: string[] = [];
  const revoked: string[] = [];
  beforeEach(() => {
    created.length = 0;
    revoked.length = 0;
    vi.stubGlobal('URL', { createObjectURL: () => { const url = `blob:test/${created.length}`; created.push(url); return url; }, revokeObjectURL: (url: string) => { revoked.push(url); } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reads the bytes through the same-origin inline blob route, once, and revokes on destroy', async () => {
    const { images, fetcher } = setup();
    const cache = images.createUrlCache('n1');
    expect(await cache.resolve(SHA)).toBe('blob:test/0');
    expect(await cache.resolve(SHA)).toBe('blob:test/0');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(`/api/v1/savesphere/blobs/${SHA}?disposition=inline`, expect.objectContaining({ credentials: 'same-origin' }));
    cache.destroy();
    expect(revoked).toEqual(['blob:test/0']);
  });

  it('refuses bytes that are not a raster picture, and a failed request', async () => {
    const html = setup({ fetcher: reply(new Blob(['<html></html>'], { type: 'text/html' })) });
    await expect(html.images.createUrlCache('n1').resolve(SHA)).rejects.toThrow(/not a picture/);
    const svg = setup({ fetcher: reply(new Blob(['<svg/>'], { type: 'image/svg+xml' })) });
    await expect(svg.images.createUrlCache('n1').resolve(SHA)).rejects.toThrow(/not a picture/);
    const missing = setup({ fetcher: reply(null, 404) });
    await expect(missing.images.createUrlCache('n1').resolve(SHA)).rejects.toMatchObject({ kind: 'not-found' });
    expect(created).toEqual([]);
  });

  it('re-types a mislabelled body from its own bytes', async () => {
    const { images } = setup({ fetcher: reply(new Blob([pngBytes(4, 4)], { type: 'application/octet-stream' })) });
    expect(await images.createUrlCache('n1').resolve(SHA)).toBe('blob:test/0');
  });

  it('on the desktop copy reads the attachment of this note over IPC by its hash', async () => {
    const readAttachment = vi.fn(async () => ({ blob: new Blob([pngBytes(4, 4) as BlobPart], { type: 'image/png' }), name: 'shot.png', mediaType: 'image/png', fetchedFromHub: false }));
    const { images, port, fetcher } = setup({ replica: { readAttachment }, canUpload: false });
    const cache = images.createUrlCache('n1');
    expect(await cache.resolve(SHA)).toBe('blob:test/0');
    expect(readAttachment).toHaveBeenCalledWith('att1');
    expect(fetcher).not.toHaveBeenCalled();
    expect(port.listAttachments).toHaveBeenCalledTimes(1);
    await expect(cache.resolve('b'.repeat(64))).rejects.toMatchObject({ kind: 'not-found' });
  });
});
