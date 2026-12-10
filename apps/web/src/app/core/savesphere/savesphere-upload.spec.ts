import { describe, expect, it } from 'vitest';
import { UPLOAD_MAX_DECLARED_SIZE } from '@dude-devtools/contracts/hub';
import {
  UPLOAD_MAX_SIZE, canCancelUpload, canDismissUpload, canRetryUpload, createUploadJob, describeUpload, isUploadActive, reduceUpload, uploadPercent, validateUploadFile,
  type UploadEvent, type UploadJob,
} from './savesphere-upload';

const start = (size = 1000, purpose: UploadJob['purpose'] = { kind: 'attachment', itemId: 'a' }): UploadJob => createUploadJob('k', purpose, { name: 'report.pdf', size });
const run = (job: UploadJob, ...events: UploadEvent[]): UploadJob => events.reduce(reduceUpload, job);

describe('upload limit mirror', () => {
  it('agrees with the SS1 upload contract', () => {
    expect(UPLOAD_MAX_SIZE).toBe(UPLOAD_MAX_DECLARED_SIZE);
  });
});

describe('reduceUpload', () => {
  it('goes uploading, attaching, done and reports the created item of a file-item job', () => {
    const job = run(start(1000, { kind: 'file-item' }), { type: 'session', uploadId: 'u1' }, { type: 'progress', receivedBytes: 500 }, { type: 'uploaded' });
    expect(job).toMatchObject({ phase: 'attaching', uploadId: 'u1', receivedBytes: 1000 });
    expect(run(job, { type: 'done', itemId: 'new1' })).toMatchObject({ phase: 'done', resultItemId: 'new1', error: null });
  });

  it('only moves progress forward and never past the file, and ignores it once not uploading', () => {
    const job = run(start(1000), { type: 'progress', receivedBytes: 600 }, { type: 'progress', receivedBytes: 200 });
    expect(job.receivedBytes).toBe(600);
    expect(run(job, { type: 'progress', receivedBytes: 5000 }).receivedBytes).toBe(1000);
    expect(run(job, { type: 'uploaded' }, { type: 'progress', receivedBytes: 1 }).receivedBytes).toBe(1000);
  });

  it('keeps the session of a network failure so Retry resumes it with the bytes already sent', () => {
    const failed = run(start(), { type: 'session', uploadId: 'u1' }, { type: 'progress', receivedBytes: 400 }, { type: 'failed', message: 'The Hub could not be reached.', resumable: true });
    expect(failed).toMatchObject({ phase: 'failed', resumable: true, uploadId: 'u1', error: 'The Hub could not be reached.' });
    expect(run(failed, { type: 'retry' })).toMatchObject({ phase: 'uploading', uploadId: 'u1', receivedBytes: 400, error: null, resumable: false });
  });

  it('is not resumable without a session, and a refusal starts over', () => {
    expect(run(start(), { type: 'failed', message: 'x', resumable: true }).resumable).toBe(false);
    const refused = run(start(), { type: 'session', uploadId: 'u1' }, { type: 'progress', receivedBytes: 400 }, { type: 'failed', message: 'refused', resumable: false });
    expect(run(refused, { type: 'retry' })).toMatchObject({ phase: 'uploading', uploadId: null, receivedBytes: 0 });
  });

  it('cancels only while uploading, and a cancelled upload restarts from nothing', () => {
    const cancelled = run(start(), { type: 'session', uploadId: 'u1' }, { type: 'progress', receivedBytes: 300 }, { type: 'cancel' });
    expect(cancelled.phase).toBe('cancelled');
    expect(run(cancelled, { type: 'retry' })).toMatchObject({ phase: 'uploading', uploadId: null, receivedBytes: 0 });
    const attaching = run(start(), { type: 'uploaded' });
    expect(run(attaching, { type: 'cancel' }).phase).toBe('attaching');
    expect(canCancelUpload(attaching)).toBe(false);
  });

  it('fails during attaching and resumes into a fresh pass that skips the transfer on the Hub', () => {
    const failed = run(start(), { type: 'session', uploadId: 'u9' }, { type: 'uploaded' }, { type: 'failed', message: 'unreachable', resumable: true });
    expect(failed).toMatchObject({ phase: 'failed', resumable: true });
    expect(run(failed, { type: 'retry' })).toMatchObject({ phase: 'uploading', uploadId: 'u9', receivedBytes: 1000 });
  });

  it('ignores events that do not fit the phase', () => {
    const done = run(start(), { type: 'uploaded' }, { type: 'done' });
    expect(run(done, { type: 'failed', message: 'late', resumable: true })).toBe(done);
    expect(run(done, { type: 'retry' })).toBe(done);
    expect(run(done, { type: 'cancel' })).toBe(done);
    expect(run(start(), { type: 'retry' }).phase).toBe('uploading');
    expect(run(run(start(), { type: 'failed', message: 'x', resumable: false }), { type: 'session', uploadId: 'zz' }).uploadId).toBeNull();
  });
});

describe('upload state helpers', () => {
  it('computes the percent, with attaching and done at 100', () => {
    expect(uploadPercent(start(1000))).toBe(0);
    expect(uploadPercent(run(start(1000), { type: 'progress', receivedBytes: 999 }))).toBe(99);
    expect(uploadPercent(run(start(1000), { type: 'uploaded' }))).toBe(100);
    expect(uploadPercent(start(0))).toBe(0);
  });

  it('says what each action may do', () => {
    const uploading = start();
    const failed = run(start(), { type: 'failed', message: 'x', resumable: false });
    const done = run(start(), { type: 'uploaded' }, { type: 'done' });
    expect([uploading, failed, done].map((j) => [isUploadActive(j), canRetryUpload(j), canDismissUpload(j)])).toEqual([[true, false, false], [false, true, true], [false, false, true]]);
  });

  it('describes every phase in a sentence', () => {
    expect(describeUpload(run(start(2048), { type: 'progress', receivedBytes: 1024 }))).toBe('Uploading report.pdf, 50% of 2.0 KiB');
    expect(describeUpload(run(start(), { type: 'uploaded' }))).toBe('Adding report.pdf');
    expect(describeUpload(run(start(1000, { kind: 'file-item' }), { type: 'uploaded' }))).toBe('Creating the file item for report.pdf');
    expect(describeUpload(run(start(), { type: 'uploaded' }, { type: 'done' }))).toBe('Added report.pdf');
    expect(describeUpload(run(start(), { type: 'cancel' }))).toBe('Cancelled the upload of report.pdf');
    const failed = run(start(), { type: 'session', uploadId: 'u' }, { type: 'failed', message: 'Down.', resumable: true });
    expect(describeUpload(failed)).toBe('Could not add report.pdf. The upload can be resumed. Down.');
    expect(createUploadJob('k', { kind: 'file-item' }, { name: '', size: 5 }).fileName).toBe('Unnamed file');
  });
});

describe('validateUploadFile', () => {
  it('refuses an empty file and one past the sanity ceiling, and invents no other limit', () => {
    expect(validateUploadFile({ name: 'a.txt', size: 0 })).toContain('is empty');
    expect(validateUploadFile({ name: 'huge.bin', size: UPLOAD_MAX_SIZE + 1 })).toContain('larger than 1 TiB');
    expect(validateUploadFile({ name: 'big.bin', size: 50 * 1024 ** 3 })).toBeNull();
    expect(validateUploadFile({ name: 'a', size: 1 })).toBeNull();
    expect(validateUploadFile({ name: '', size: 0 })).toContain('That file is empty');
  });
});
