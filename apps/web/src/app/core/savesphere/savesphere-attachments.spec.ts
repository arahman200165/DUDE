import { describe, expect, it } from 'vitest';
import { SAVESPHERE_INLINE_MEDIA_TYPES, saveSphereBlobServing } from '@dude/contracts/hub';
import {
  INLINE_MEDIA_TYPES, ORIGINAL_CANNOT_BE_REMOVED, originalOf, previewKindOf, removedCount, saveSphereInlineHref, toAttachmentRow, visibleAttachments,
} from './savesphere-attachments';
import { attachment } from './testing/fake-savesphere-port';

describe('preview policy mirror of saveSphereBlobServing', () => {
  it('lists exactly the contract inline types', () => {
    expect([...INLINE_MEDIA_TYPES].sort()).toEqual([...SAVESPHERE_INLINE_MEDIA_TYPES].sort());
  });

  it('agrees with the Hub on which types can be shown in place, over inert and hostile types', () => {
    const types = [
      ...SAVESPHERE_INLINE_MEDIA_TYPES, 'IMAGE/PNG', 'Text/Plain', 'text/plain; charset=utf-8', 'image/svg+xml', 'text/html', 'application/pdf', 'application/xhtml+xml',
      'application/javascript', 'text/xml', 'image/svg+xml; charset=utf-8', 'application/octet-stream', 'audio/x-unknown', '',
    ];
    for (const type of types) {
      const inline = saveSphereBlobServing(type, 'inline').disposition === 'inline';
      const kind = previewKindOf(type);
      expect(kind !== 'none' && kind !== 'svg', type).toBe(inline);
    }
  });

  it('classifies the embeddable kinds and makes an SVG a download', () => {
    expect(previewKindOf('image/webp')).toBe('image');
    expect(previewKindOf('audio/flac')).toBe('audio');
    expect(previewKindOf('video/mp4')).toBe('video');
    expect(previewKindOf('text/plain')).toBe('text');
    expect(previewKindOf('image/svg+xml')).toBe('svg');
    expect(previewKindOf('text/html')).toBe('none');
    expect(previewKindOf('application/pdf')).toBe('none');
  });
});

describe('toAttachmentRow', () => {
  it('shows an attachment with preview, download and the right actions', () => {
    const row = toAttachmentRow(attachment('a1', { name: 'pic.png', mediaType: 'image/png', size: 2048 }));
    expect(row).toMatchObject({ name: 'pic.png', sizeLabel: '2.0 KiB', roleLabel: 'Attachment', canTrash: true, canRestore: false, preview: 'image', trashed: false });
    expect(row.inlineHref).toBe(`/api/v1/savesphere/blobs/${'a'.repeat(64)}?disposition=inline`);
    expect(row.downloadHref).toBe(`/api/v1/savesphere/blobs/${'a'.repeat(64)}`);
  });

  it('never offers to remove an original, and says why', () => {
    const row = toAttachmentRow(attachment('o', { role: 'original' }));
    expect(row).toMatchObject({ isOriginal: true, canTrash: false, roleLabel: 'Original file' });
    expect(ORIGINAL_CANNOT_BE_REMOVED).toContain('goes to the trash with its item');
  });

  it('keeps a removed file downloadable and restorable but not loaded in place', () => {
    const row = toAttachmentRow(attachment('t', { trashedAt: '2026-12-02T00:00:00.000Z' }));
    expect(row).toMatchObject({ trashed: true, canTrash: false, canRestore: true, inlineHref: null });
    expect(row.downloadHref).not.toBeNull();
  });

  it('gives a download-only type no inline address', () => {
    for (const mediaType of ['image/svg+xml', 'application/pdf', 'text/html']) expect(toAttachmentRow(attachment('x', { mediaType })).inlineHref).toBeNull();
  });

  it('refuses a malformed hash instead of building an address from it', () => {
    expect(saveSphereInlineHref('../x')).toBeNull();
    expect(toAttachmentRow(attachment('x', { sha256: 'nothex' })).downloadHref).toBeNull();
  });
});

describe('visible and removed attachments', () => {
  const list = [attachment('a'), attachment('b', { trashedAt: '2026-12-02T00:00:00.000Z' }), attachment('c', { role: 'original' })];

  it('hides removed ones unless asked and counts them', () => {
    expect(visibleAttachments(list, false).map((a) => a.id)).toEqual(['a', 'c']);
    expect(visibleAttachments(list, true).map((a) => a.id)).toEqual(['a', 'b', 'c']);
    expect(removedCount(list)).toBe(1);
  });

  it('finds the original of a file item', () => {
    expect(originalOf(list)?.id).toBe('c');
    expect(originalOf([attachment('a')])).toBeNull();
  });
});
