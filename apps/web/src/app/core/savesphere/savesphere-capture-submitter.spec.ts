import { describe, expect, it, vi } from 'vitest';
import type { CaptureDraft } from './savesphere-capture';
import { CAPTURE_OFFLINE_MESSAGE } from './savesphere-capture';
import { PortCaptureSubmitter } from './savesphere-capture-submitter';
import { SaveSphereError } from './savesphere.port';

const KEY = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11';
const draft = (overrides: Partial<CaptureDraft> = {}): CaptureDraft => ({ idempotencyKey: KEY, channel: 'quick', clientAt: '2026-12-08T10:00:00.000Z', text: 'hello', ...overrides });
const file = (name: string): File => new File(['abc'], name, { type: 'text/plain' });
const receipt = (key = KEY, duplicate = false) => ({ itemId: 'item1', key, channel: 'quick' as const, outcome: 'created' as const, duplicate });

function setup(options: { uploadFile?: ReturnType<typeof vi.fn>; capture?: ReturnType<typeof vi.fn>; online?: boolean } = {}) {
  const calls: string[] = [];
  const uploadFile = options.uploadFile ?? vi.fn(async (f: File) => {
    calls.push(`upload:${f.name}`);
    return { uploadId: `up-${f.name}`, sha256: 'a'.repeat(64), size: f.size };
  });
  const capture = options.capture ?? vi.fn(async (envelope: { idempotencyKey: string }) => {
    calls.push('capture');
    return receipt(envelope.idempotencyKey);
  });
  const online = { value: options.online ?? true };
  const submitter = new PortCaptureSubmitter({ uploadFile, capture } as never, { online: () => online.value });
  return { submitter, uploadFile, capture, calls, online };
}

describe('PortCaptureSubmitter', () => {
  it('posts a text capture with the draft key and no files', async () => {
    const { submitter, capture, uploadFile } = setup();
    expect(await submitter.submit(draft(), [])).toMatchObject({ itemId: 'item1', key: KEY });
    expect(uploadFile).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledWith({ idempotencyKey: KEY, channel: 'quick', clientAt: '2026-12-08T10:00:00.000Z', text: 'hello' });
  });

  it('uploads every file, one after another and in order, before posting the envelope with the upload ids', async () => {
    const { submitter, calls, capture } = setup();
    await submitter.submit(draft({ text: undefined }), [file('a.txt'), file('b.txt')]);
    expect(calls).toEqual(['upload:a.txt', 'upload:b.txt', 'capture']);
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ files: ['up-a.txt', 'up-b.txt'] }));
  });

  it('never starts the next upload before the previous one has finished', async () => {
    const order: string[] = [];
    const uploadFile = vi.fn(async (f: File) => {
      order.push(`start:${f.name}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(`end:${f.name}`);
      return { uploadId: `up-${f.name}`, sha256: '', size: 1 };
    });
    const { submitter } = setup({ uploadFile });
    await submitter.submit(draft({ text: undefined }), [file('a'), file('b')]);
    expect(order).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  it('keeps the same idempotency key across a retry and does not send a finished upload again', async () => {
    let failCapture = true;
    const capture = vi.fn(async (envelope: { idempotencyKey: string; files?: string[] }) => {
      if (failCapture) throw new SaveSphereError('unreachable', 'The Hub could not be reached.');
      return receipt(envelope.idempotencyKey);
    });
    const { submitter, uploadFile } = setup({ capture });
    const files = [file('a.txt')];
    await expect(submitter.submit(draft({ text: undefined }), files)).rejects.toMatchObject({ kind: 'unreachable' });
    failCapture = false;
    await expect(submitter.submit(draft({ text: undefined }), files)).resolves.toMatchObject({ key: KEY });
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture.mock.calls[0]![0].idempotencyKey).toBe(KEY);
    expect(capture.mock.calls[1]![0].idempotencyKey).toBe(KEY);
    expect(capture.mock.calls[1]![0].files).toEqual(['up-a.txt']);
  });

  it('continues an upload session that was left open instead of starting over', async () => {
    let attempt = 0;
    const uploadFile = vi.fn(async (f: File, options?: { uploadId?: string; onSession?: (id: string) => void }) => {
      attempt += 1;
      if (attempt === 1) {
        options?.onSession?.('session-1');
        throw new SaveSphereError('unreachable', 'The Hub could not be reached.');
      }
      expect(options?.uploadId).toBe('session-1');
      return { uploadId: 'session-1', sha256: '', size: f.size };
    });
    const { submitter, capture } = setup({ uploadFile });
    const files = [file('big.bin')];
    await expect(submitter.submit(draft({ text: undefined }), files)).rejects.toBeInstanceOf(SaveSphereError);
    await submitter.submit(draft({ text: undefined }), files);
    expect(uploadFile).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ files: ['session-1'] }));
  });

  it('starts a file over when the Hub says its session can no longer be continued', async () => {
    let attempt = 0;
    const uploadFile = vi.fn(async (f: File, options?: { uploadId?: string; onSession?: (id: string) => void }) => {
      attempt += 1;
      if (attempt === 1) {
        options?.onSession?.('dead');
        throw Object.assign(new Error('abandoned'), { name: 'UploadAbandonedError' });
      }
      expect(options?.uploadId).toBeUndefined();
      return { uploadId: 'fresh', sha256: '', size: f.size };
    });
    const { submitter, capture } = setup({ uploadFile });
    const files = [file('x')];
    await expect(submitter.submit(draft({ text: undefined }), files)).rejects.toMatchObject({ reason: 'upload-abandoned' });
    await expect(submitter.submit(draft({ text: undefined }), files)).resolves.toBeDefined();
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ files: ['fresh'] }));
  });

  it('does not upload or post when offline, with a clear sentence, and works once back online with the same key', async () => {
    const { submitter, uploadFile, capture, online } = setup({ online: false });
    await expect(submitter.submit(draft(), [file('a')])).rejects.toMatchObject({ kind: 'unreachable', message: CAPTURE_OFFLINE_MESSAGE });
    expect(uploadFile).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    online.value = true;
    await expect(submitter.submit(draft(), [file('a')])).resolves.toMatchObject({ key: KEY });
  });

  it('answers a replayed key (duplicate) as the success it is', async () => {
    const capture = vi.fn(async () => receipt(KEY, true));
    const { submitter } = setup({ capture });
    expect(await submitter.submit(draft(), [])).toMatchObject({ duplicate: true });
  });

  it('refuses an empty capture and too many files without any request', async () => {
    const { submitter, capture, uploadFile } = setup();
    await expect(submitter.submit(draft({ text: undefined }), [])).rejects.toMatchObject({ kind: 'rejected' });
    await expect(submitter.submit(draft({ text: undefined }), Array.from({ length: 51 }, (_, i) => file(`f${i}`)))).rejects.toMatchObject({ kind: 'rejected' });
    expect(capture).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('reports progress per file', async () => {
    const uploadFile = vi.fn(async (f: File, options?: { onProgress?: (p: { receivedBytes: number; totalBytes: number }) => void }) => {
      options?.onProgress?.({ receivedBytes: 1, totalBytes: 3 });
      return { uploadId: `up-${f.name}`, sha256: '', size: f.size };
    });
    const { submitter } = setup({ uploadFile });
    const progress = vi.fn();
    await submitter.submit(draft({ text: undefined }), [file('a'), file('b')], { onProgress: progress });
    expect(progress).toHaveBeenCalledWith({ fileIndex: 0, fileCount: 2, receivedBytes: 1, totalBytes: 3 });
    expect(progress).toHaveBeenCalledWith({ fileIndex: 1, fileCount: 2, receivedBytes: 1, totalBytes: 3 });
  });

  it('turns a raw failure into a SaveSphereError', async () => {
    const capture = vi.fn(async () => { throw Object.assign(new Error('Bad'), { name: 'HubApiError', status: 400, message: 'The Hub refused this capture.' }); });
    const { submitter } = setup({ capture });
    await expect(submitter.submit(draft(), [])).rejects.toBeInstanceOf(SaveSphereError);
  });
});
