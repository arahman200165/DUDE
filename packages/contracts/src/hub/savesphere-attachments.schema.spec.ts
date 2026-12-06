import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import {
  SAVESPHERE_INLINE_MEDIA_TYPES, SAVESPHERE_OWN_TYPE_ATTACHMENT_ONLY_MEDIA_TYPES, SaveSphereAttachment, SaveSphereAttachmentCreateRequest, SaveSphereAttachmentListQuery,
  SaveSphereBlobParams, SaveSphereBlobQuery, saveSphereBlobServing, saveSphereContentDisposition,
} from './savesphere-attachments.schema.js';

const ID = '0199abcd-ef01-7123-8abc-0123456789ab';
const T = '2026-10-31T00:00:00.000Z';
const attachment = { id: ID, itemId: ID, sha256: 'a'.repeat(64), name: 'a.bin', mediaType: 'application/zip', size: 3, role: 'original', trashedAt: null, revision: 1, createdAt: T };

describe('SaveSphere attachment contracts', () => {
  it('describes an attachment and refuses a malformed one', () => {
    expect(Value.Check(SaveSphereAttachment, attachment)).toBe(true);
    expect(Value.Check(SaveSphereAttachment, { ...attachment, trashedAt: T })).toBe(true);
    for (const bad of [{ sha256: 'A'.repeat(64) }, { sha256: 'a'.repeat(63) }, { name: '' }, { name: 'x'.repeat(256) }, { size: -1 }, { role: 'cover' }, { revision: 0 }]) {
      expect(Value.Check(SaveSphereAttachment, { ...attachment, ...bad }), JSON.stringify(bad)).toBe(false);
    }
  });

  it('takes a create request, a list query and a blob request strictly', () => {
    expect(Value.Check(SaveSphereAttachmentCreateRequest, { uploadId: 'u1' })).toBe(true);
    expect(Value.Check(SaveSphereAttachmentCreateRequest, { uploadId: 'u1', name: 'n', mediaType: 'text/plain', role: 'attachment' })).toBe(true);
    for (const bad of [{}, { uploadId: '' }, { uploadId: 'u1', role: 'cover' }, { uploadId: 'u1', extra: 1 }]) expect(Value.Check(SaveSphereAttachmentCreateRequest, bad)).toBe(false);
    for (const ok of [{}, { trashed: 'true' }, { trashed: 'false' }, { trashed: 'any' }]) expect(Value.Check(SaveSphereAttachmentListQuery, ok)).toBe(true);
    for (const bad of [{ trashed: true }, { trashed: 'maybe' }, { other: '1' }]) expect(Value.Check(SaveSphereAttachmentListQuery, bad)).toBe(false);
    expect(Value.Check(SaveSphereBlobParams, { sha: 'f'.repeat(64) })).toBe(true);
    for (const bad of ['', 'f'.repeat(63), 'F'.repeat(64), `${'f'.repeat(63)}g`]) expect(Value.Check(SaveSphereBlobParams, { sha: bad })).toBe(false);
    expect(Value.Check(SaveSphereBlobQuery, { disposition: 'inline' })).toBe(true);
    expect(Value.Check(SaveSphereBlobQuery, { disposition: 'sideways' })).toBe(false);
  });

  it('serves only inert media under its own type, and inline only on request', () => {
    expect(saveSphereBlobServing('image/png')).toEqual({ contentType: 'image/png', disposition: 'attachment' });
    expect(saveSphereBlobServing('image/png', 'inline')).toEqual({ contentType: 'image/png', disposition: 'inline' });
    expect(saveSphereBlobServing('IMAGE/PNG', 'inline')).toEqual({ contentType: 'image/png', disposition: 'inline' });
    expect(saveSphereBlobServing('text/plain', 'inline')).toEqual({ contentType: 'text/plain; charset=utf-8', disposition: 'inline' });
    expect(saveSphereBlobServing('video/mp4', 'attachment').disposition).toBe('attachment');
    expect(saveSphereBlobServing('image/svg+xml', 'inline')).toEqual({ contentType: 'image/svg+xml', disposition: 'attachment' });
    for (const risky of ['text/html', 'application/xhtml+xml', 'application/pdf', 'application/javascript', 'text/xml', 'application/octet-stream', 'text/markdown', 'x/unknown']) {
      expect(saveSphereBlobServing(risky, 'inline'), risky).toEqual({ contentType: 'application/octet-stream', disposition: 'attachment' });
    }
    // The two lists never overlap, and no script-capable type is on the inline list.
    for (const type of SAVESPHERE_OWN_TYPE_ATTACHMENT_ONLY_MEDIA_TYPES) expect(SAVESPHERE_INLINE_MEDIA_TYPES as readonly string[]).not.toContain(type);
    for (const type of ['text/html', 'image/svg+xml', 'application/pdf', 'application/xhtml+xml']) expect(SAVESPHERE_INLINE_MEDIA_TYPES as readonly string[]).not.toContain(type);
  });

  it('writes a Content-Disposition that a file name cannot break out of', () => {
    expect(saveSphereContentDisposition('attachment', 'plain.txt')).toBe(`attachment; filename="plain.txt"; filename*=UTF-8''plain.txt`);
    expect(saveSphereContentDisposition('inline', 'a b.png')).toBe(`inline; filename="a b.png"; filename*=UTF-8''a%20b.png`);
    const hostile = 'x"; filename="evil.html\r\nSet-Cookie: a=b\\\'()*;%';
    const header = saveSphereContentDisposition('attachment', hostile);
    expect(header).not.toMatch(/[\r\n]/);
    const ascii = /^attachment; filename="([^"]*)"; filename\*=UTF-8''([A-Za-z0-9%._~-]*)$/.exec(header);
    expect(ascii).not.toBeNull();
    expect(decodeURIComponent(ascii![2]!)).toBe(hostile);
    expect(ascii![1]).not.toMatch(/["\\%;]/);
  });
});
