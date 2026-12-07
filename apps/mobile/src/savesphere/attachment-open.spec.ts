import { describe, expect, it, vi } from 'vitest';
import { openAttachment, type AttachmentOpenDeps } from './attachment-open';
import type { AttachmentRow } from './query';

const row = (overrides: Partial<AttachmentRow> = {}): AttachmentRow => ({
  id: 'att-1', itemId: 'note-1', sha256: 'a'.repeat(64), name: 'plan.pdf', mediaType: 'application/pdf', size: 10, role: 'attachment', trashedAt: null, createdAt: '2026-12-06T10:00:00.000Z', blob: 'present', ...overrides,
});

function deps(attachment: AttachmentRow | null, overrides: Partial<AttachmentOpenDeps> = {}) {
  const calls: string[] = [];
  const value: AttachmentOpenDeps = {
    replica: { getAttachment: async () => attachment, touchBlob: async () => { calls.push('touch'); return true; } },
    engine: () => ({ fetchAttachment: async () => { calls.push('fetch'); } }),
    files: { uriOf: async () => 'file:///blobs/aaaa' },
    share: async (uri, mediaType, name) => { calls.push(`share ${uri} ${mediaType} ${name}`); },
    ...overrides,
  };
  return { value, calls };
}

describe('openAttachment', () => {
  it('shares a blob that is on the device without fetching it', async () => {
    const { value, calls } = deps(row());
    await expect(openAttachment(value, 'att-1')).resolves.toEqual({ ok: true, uri: 'file:///blobs/aaaa', name: 'plan.pdf' });
    expect(calls).toEqual(['touch', 'share file:///blobs/aaaa application/pdf plan.pdf']);
  });

  it('fetches a missing blob from the Hub first (download), then shares it', async () => {
    const { value, calls } = deps(row({ blob: 'absent' }));
    await expect(openAttachment(value, 'att-1')).resolves.toMatchObject({ ok: true });
    expect(calls.slice(0, 2)).toEqual(['fetch', 'touch']);
  });

  it('says why when there is no session, no attachment, the wrong note or the fetch is refused', async () => {
    expect(await openAttachment(deps(row({ blob: 'absent' }), { engine: () => null }).value, 'att-1')).toMatchObject({ ok: false, reason: expect.stringContaining('not reached this device') });
    expect(await openAttachment(deps(null).value, 'att-1')).toMatchObject({ ok: false });
    const wrong = deps(row());
    expect(await openAttachment(wrong.value, 'att-1', { itemId: 'note-2' })).toMatchObject({ ok: false });
    expect(wrong.calls).toEqual([]);
    const refused = deps(row({ blob: 'absent' }), { engine: () => ({ fetchAttachment: async () => { throw Object.assign(new Error('x'), { reason: 'over-budget' }); } }) });
    expect(await openAttachment(refused.value, 'att-1')).toMatchObject({ ok: false, reason: expect.stringContaining('storage budget') });
  });

  it('reports a share failure in words, never the raw error', async () => {
    const share = vi.fn(async () => { throw new Error('boom: /data/secret/path'); });
    const result = await openAttachment(deps(row(), { share }).value, 'att-1');
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});
