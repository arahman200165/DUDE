import { describe, expect, it } from 'vitest';
import { parseManifest, pendingCount, serializeManifest, type PendingManifest } from './pending';

const manifest = (): PendingManifest => ({ version: 1, itemId: 'item-0123456789', createdAt: 5, pages: [{ file: 'page-001.jpg', name: 'a.jpg', size: 10, sha256: 'ab'.repeat(32), alt: 'Scanned page 1', state: 'waiting' }] });

describe('the pending manifest', () => {
  it('round-trips', () => { expect(parseManifest(serializeManifest(manifest()))).toEqual(manifest()); });
  it('refuses anything that is not exactly a manifest', () => {
    const base = manifest();
    const bad = [
      null, '', 'not json', '[]', JSON.stringify({ ...base, version: 2 }), JSON.stringify({ ...base, itemId: '../x' }), JSON.stringify({ ...base, pages: [] }),
      JSON.stringify({ ...base, pages: [{ ...base.pages[0], file: '../page-001.jpg' }] }), JSON.stringify({ ...base, pages: [{ ...base.pages[0], sha256: 'xyz' }] }),
      JSON.stringify({ ...base, pages: [{ ...base.pages[0], state: 'done' }] }), JSON.stringify({ ...base, pages: [{ ...base.pages[0], size: 0 }] }),
    ];
    for (const text of bad) expect(parseManifest(text)).toBeNull();
  });
  it('counts waiting pages only', () => {
    const m = manifest();
    expect(pendingCount({ ...m, pages: [m.pages[0]!, { ...m.pages[0]!, state: 'uploaded' }, { ...m.pages[0]!, state: 'refused' }] })).toBe(1);
  });
});
