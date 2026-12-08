import { describe, expect, it } from 'vitest';
import { CAPTURE_FORMAT_VERSION, isStagedRelPath, parseEnvelope, parseFailedMarker, parseQueueStatus, parseUploadState, safeFileName, serializeEnvelope, serializeFailedMarker, serializeQueueStatus, stagedRelPath, toWireEnvelope, type QueuedCaptureEnvelope } from './format';

const key = '0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b';
const sha = 'a'.repeat(64);
const envelope = (extra: Record<string, unknown> = {}): string => JSON.stringify({
  version: 1, idempotencyKey: key, channel: 'share-android', clientAt: '2026-12-08T10:00:00.000Z', text: 'hello', url: 'https://example.com/a',
  files: [{ name: 'a.pdf', mime: 'application/pdf', size: 12, sha256: sha, relPath: 'files/000-a.pdf' }], ...extra,
});

describe('envelope.json', () => {
  it('reads a complete envelope and round-trips it', () => {
    const parsed = parseEnvelope(envelope(), key);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toMatchObject({ version: CAPTURE_FORMAT_VERSION, idempotencyKey: key, channel: 'share-android', text: 'hello', url: 'https://example.com/a' });
    expect(parsed.value.files).toEqual([{ name: 'a.pdf', mime: 'application/pdf', size: 12, sha256: sha, relPath: 'files/000-a.pdf' }]);
    const again = parseEnvelope(serializeEnvelope(parsed.value), key);
    expect(again).toEqual(parsed);
  });

  it('reads the spike spellings (key, createdAt, subject) as the canonical fields and ignores unknown fields', () => {
    const legacy = JSON.stringify({ version: 1, key, channel: 'share-android', createdAt: '2026-12-08T10:00:00.000Z', subject: 'A page', text: null, url: null, files: [], persistedGrant: true });
    const parsed = parseEnvelope(legacy, key);
    expect(parsed.ok && parsed.value).toMatchObject({ idempotencyKey: key, clientAt: '2026-12-08T10:00:00.000Z', title: 'A page', files: [] });
    expect(parsed.ok && 'text' in parsed.value).toBe(false);
  });

  it('keeps copy failures the intake recorded, bounded', () => {
    const parsed = parseEnvelope(envelope({ failures: [{ name: 'big.mov', reason: 'IOException' }, { nope: 1 }] }), key);
    expect(parsed.ok && parsed.value.failures).toEqual([{ name: 'big.mov', reason: 'IOException' }]);
  });

  it.each([
    ['not json', '{', 'not-json'],
    ['an array', '[]', 'shape'],
    ['a different version', envelope({ version: 2 }), 'version'],
    ['a key that is not the directory', envelope({ idempotencyKey: '0198a1b2-c3d4-7e5f-8a6b-000000000000' }), 'key-mismatch'],
    ['a server-side channel', envelope({ channel: 'gmail' }), 'channel'],
    ['an unknown channel', envelope({ channel: 'nope' }), 'channel'],
    ['no time', envelope({ clientAt: undefined }), 'client-at'],
    ['a time that is not a date', envelope({ clientAt: 'yesterday' }), 'client-at'],
    ['a title over 300', envelope({ title: 'x'.repeat(301) }), 'title-too-long'],
    ['a text that is not a string', envelope({ text: 5 }), 'text-type'],
    ['a URL over 8192', envelope({ url: `https://e.com/${'x'.repeat(8200)}` }), 'url-too-long'],
    ['a remark over 4000', envelope({ remark: 'x'.repeat(4001) }), 'remark-too-long'],
    ['more than 50 files', envelope({ files: Array.from({ length: 51 }, (_, i) => ({ name: 'a', mime: 'text/plain', size: 1, sha256: null, relPath: stagedRelPath(i, 'a') })) }), 'files'],
    ['a file path that escapes', envelope({ files: [{ name: 'a', mime: 'text/plain', size: 1, relPath: 'files/../../x' }] }), 'file-path'],
    ['a file path with a separator', envelope({ files: [{ name: 'a', mime: 'text/plain', size: 1, relPath: 'files/000-a/b' }] }), 'file-path'],
    ['an absolute file path', envelope({ files: [{ name: 'a', mime: 'text/plain', size: 1, relPath: '/etc/passwd' }] }), 'file-path'],
    ['a bad hash', envelope({ files: [{ name: 'a', mime: 'text/plain', size: 1, sha256: 'xyz', relPath: 'files/000-a' }] }), 'file-sha256'],
    ['a negative size', envelope({ files: [{ name: 'a', mime: 'text/plain', size: -1, relPath: 'files/000-a' }] }), 'file-size'],
    ['a bad mime', envelope({ files: [{ name: 'a', mime: 'nope', size: 1, relPath: 'files/000-a' }] }), 'file-mime'],
    ['the same file twice', envelope({ files: [{ name: 'a', mime: 'text/plain', size: 1, relPath: 'files/000-a' }, { name: 'b', mime: 'text/plain', size: 1, relPath: 'files/000-a' }] }), 'file-duplicate'],
  ])('refuses %s', (_name, text, reason) => {
    expect(parseEnvelope(text, key)).toEqual({ ok: false, reason });
  });

  it('refuses a directory name that is not a UUIDv7', () => {
    expect(parseEnvelope(envelope({ idempotencyKey: undefined }), 'not-a-key')).toEqual({ ok: false, reason: 'key' });
  });

  it('accepts a text over 256 KiB so it can be refused as too large instead of as unreadable', () => {
    const big = 'x'.repeat(300 * 1024);
    expect(parseEnvelope(envelope({ text: big }), key).ok).toBe(true);
  });
});

describe('staged file names', () => {
  it('sanitises a display name like the Kotlin intake', () => {
    expect(safeFileName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeFileName('a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j');
    expect(safeFileName('.hidden')).toBe('hidden');
    expect(safeFileName('   ')).toBe('shared-file');
    expect(safeFileName('')).toBe('shared-file');
    expect(safeFileName('tab\tname\u0000.txt')).toBe('tab_name_.txt');
    expect(safeFileName('x'.repeat(500))).toHaveLength(120);
    expect(safeFileName('../../etc/passwd')).not.toMatch(/[/\\]/);
  });

  it('builds an index-prefixed relative path that the envelope parser accepts', () => {
    expect(stagedRelPath(0, 'photo.jpg')).toBe('files/000-photo.jpg');
    expect(stagedRelPath(12, '../x')).toBe('files/012-_x');
    for (const name of ['a.txt', '../../x', 'a/b', '.', '..', 'x'.repeat(300)]) expect(isStagedRelPath(stagedRelPath(3, name))).toBe(true);
    // `000-..` is an ordinary file name (the index prefix comes first), not a traversal.
    expect(isStagedRelPath('files/000-..')).toBe(true);
    expect(isStagedRelPath('files/000-')).toBe(false);
    expect(isStagedRelPath('other/000-a')).toBe(false);
  });
});

describe('upload-state.json, state.json and failed.json', () => {
  it('reads the worker-shaped upload state (uploadId, done, blobRef)', () => {
    const parsed = parseUploadState(JSON.stringify({ uploads: { 'files/000-a.pdf': { uploadId: 'up1', done: true, blobRef: 'upload:up1' }, 'files/001-b': { uploadId: 'up2' } } }));
    expect(parsed).toEqual({ ok: true, value: { version: 1, uploads: { 'files/000-a.pdf': { uploadId: 'up1', done: true, blobRef: 'upload:up1' }, 'files/001-b': { uploadId: 'up2', done: false } } } });
  });
  it('refuses an upload record that names a path outside the queue or a bad id', () => {
    expect(parseUploadState(JSON.stringify({ uploads: { '../x': { uploadId: 'a' } } })).ok).toBe(false);
    expect(parseUploadState(JSON.stringify({ uploads: { 'files/000-a': { uploadId: 'a b' } } })).ok).toBe(false);
    expect(parseUploadState('nope').ok).toBe(false);
  });
  it('round-trips the queue status and refuses an unknown state or failure', () => {
    const status = { state: 'pending-upload', attempts: 2, nextAttemptAt: 1234, failure: null } as const;
    expect(parseQueueStatus(serializeQueueStatus(status))).toEqual({ ok: true, value: status });
    expect(parseQueueStatus(JSON.stringify({ state: 'saved-to-hub', attempts: 0 })).ok).toBe(false);
    expect(parseQueueStatus(JSON.stringify({ state: 'failed', attempts: 1, failure: 'because' })).ok).toBe(false);
    expect(parseQueueStatus(JSON.stringify({ state: 'failed', attempts: -1 })).ok).toBe(false);
  });
  it('reads the failure marker the Kotlin worker writes ({ status, at }) and ours', () => {
    expect(parseFailedMarker(JSON.stringify({ status: 400, at: 5 }))).toEqual({ ok: true, value: { failure: 'refused', status: 400, at: 5 } });
    expect(parseFailedMarker(JSON.stringify({ status: 413, at: 5 }))).toEqual({ ok: true, value: { failure: 'too-large', status: 413, at: 5 } });
    const ours = { failure: 'refused', code: 'staged-file-missing', at: 9 } as const;
    expect(parseFailedMarker(serializeFailedMarker(ours))).toEqual({ ok: true, value: ours });
    expect(parseFailedMarker('[]').ok).toBe(false);
  });
});

describe('the capture route body', () => {
  const queued: QueuedCaptureEnvelope = { version: 1, idempotencyKey: key, channel: 'share-android', clientAt: '2026-12-08T10:00:00.000Z', text: 'hi', files: [] };
  it('carries the same key, the device as the source and the completed upload ids in order', () => {
    expect(toWireEnvelope({ ...queued, title: 'T', url: 'https://e.com', remark: 'r' }, ['u1', 'u2'], 'dev')).toEqual({
      idempotencyKey: key, channel: 'share-android', source: { deviceId: 'dev' }, clientAt: '2026-12-08T10:00:00.000Z', title: 'T', text: 'hi', url: 'https://e.com', remark: 'r', files: ['u1', 'u2'],
    });
  });
  it('omits what the capture does not have', () => {
    expect(toWireEnvelope({ ...queued, text: undefined }, [], null)).toEqual({ idempotencyKey: key, channel: 'share-android', clientAt: '2026-12-08T10:00:00.000Z' });
  });
});
