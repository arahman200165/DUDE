import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { CAPTURE_EXPORT_FORMAT, buildCaptureExport, captureExportFileName, safeExportName, type CaptureExportManifest } from './savesphere-capture-export';
import type { QueuedCaptureContent } from './savesphere-capture-queue';

const draft = (over: Record<string, unknown> = {}) => ({ idempotencyKey: 'k-0001', channel: 'quick' as const, clientAt: '2026-12-08T10:00:00.000Z', ...over });
const NOW = new Date(2026, 11, 8, 9, 5);

describe('buildCaptureExport', () => {
  it('writes one ZIP with a JSON manifest and the files, unencrypted, with no owner or credential in it', async () => {
    const contents: QueuedCaptureContent[] = [
      { draft: draft({ text: 'first note', title: 'T' }), files: [] },
      { draft: draft({ idempotencyKey: 'k-0002', url: 'https://example.com/a', channel: 'bookmarklet' }), files: [{ name: '../evil name.txt', type: 'text/plain', size: 3, lastModified: 5, file: new File(['abc'], 'x.txt') }] },
    ];
    const result = await buildCaptureExport(contents, NOW);
    expect(result.captures).toBe(2);
    expect(result.missingFiles).toBe(0);
    expect(result.fileName).toBe('savesphere-unsent-captures-20261208-0905.zip');
    const entries = unzipSync(result.bytes);
    expect(Object.keys(entries).sort()).toEqual(['captures.json', 'files/0002-1-__evil_name.txt']);
    const manifest = JSON.parse(strFromU8(entries['captures.json']!)) as CaptureExportManifest;
    expect(manifest).toMatchObject({ format: CAPTURE_EXPORT_FORMAT, version: 1, encrypted: false });
    expect(manifest.captures[0]).toEqual({ index: 1, idempotencyKey: 'k-0001', channel: 'quick', capturedAt: '2026-12-08T10:00:00.000Z', title: 'T', text: 'first note', files: [] });
    expect(manifest.captures[1]?.files[0]).toEqual({ name: '../evil name.txt', type: 'text/plain', size: 3, lastModified: 5, path: 'files/0002-1-__evil_name.txt' });
    expect(strFromU8(entries['files/0002-1-__evil_name.txt']!)).toBe('abc');
    const text = JSON.stringify(manifest);
    expect(text).not.toMatch(/dit_|owner|token|secret|password/i);
  });

  it('lists a file that cannot be read with a null path and counts it', async () => {
    const result = await buildCaptureExport([{ draft: draft({ text: 'x' }), files: [{ name: 'gone.bin', type: '', size: 9, lastModified: 0, file: null }] }], NOW);
    expect(result.missingFiles).toBe(1);
    const manifest = JSON.parse(strFromU8(unzipSync(result.bytes)['captures.json']!)) as CaptureExportManifest;
    expect(manifest.captures[0]?.files[0]?.path).toBeNull();
  });

  it('reduces file names to safe characters and never to an empty or hidden name', () => {
    expect(safeExportName('a b/c\\d.txt')).toBe('a_b_c_d.txt');
    expect(safeExportName('...')).toBe('_');
    expect(safeExportName('')).toBe('file');
    expect(safeExportName('x'.repeat(200))).toHaveLength(80);
    expect(captureExportFileName(new Date(2026, 0, 2, 3, 4))).toBe('savesphere-unsent-captures-20260102-0304.zip');
  });
});
