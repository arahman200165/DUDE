import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveSphereError } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';
import { ATTACHMENT_SAVER, PREVIEW_URLS_MAX, SaveSphereAttachmentFiles } from './savesphere-attachment-files';

const downloaded = vi.fn();

const file = (name = 'a.png') => ({ blob: new Blob(['x'], { type: 'image/png' }), name, mediaType: 'image/png', fetchedFromHub: false });

function setup(readAttachment = vi.fn(async (_id: string) => file())) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: { replica: { readAttachment } } }, { provide: ATTACHMENT_SAVER, useValue: downloaded }] });
  return { files: TestBed.inject(SaveSphereAttachmentFiles), readAttachment };
}

describe('SaveSphereAttachmentFiles (desktop attachment bytes)', () => {
  let counter = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  beforeEach(() => {
    downloaded.mockClear();
    created.length = 0;
    revoked.length = 0;
    vi.stubGlobal('URL', { createObjectURL: () => { const url = `blob:test/${++counter}`; created.push(url); return url; }, revokeObjectURL: (url: string) => { revoked.push(url); } });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('is unsupported without a replica and does nothing', async () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: {} }] });
    const files = TestBed.inject(SaveSphereAttachmentFiles);
    expect(files.supported).toBe(false);
    await files.preview('a');
    await files.save('a');
    expect(files.stateOf('a')).toBeUndefined();
  });

  it('reads the file once and shows it from an object URL', async () => {
    const { files, readAttachment } = setup();
    const pending = files.preview('a1');
    expect(files.stateOf('a1')).toEqual({ status: 'loading', purpose: 'preview' });
    await pending;
    expect(files.stateOf('a1')).toEqual({ status: 'previewing', url: created[0] });
    await files.preview('a1');
    expect(readAttachment).toHaveBeenCalledTimes(1);
  });

  it('saves through the shared Save As under the file\'s own name, keeping a shown preview', async () => {
    const { files } = setup(vi.fn(async () => file('report.png')));
    await files.save('a1');
    expect(downloaded).toHaveBeenCalledWith(expect.any(Blob), 'report.png', 'image/png');
    expect(files.stateOf('a1')).toEqual({ status: 'saved' });
    await files.preview('a1');
    await files.save('a1');
    expect(files.stateOf('a1')).toMatchObject({ status: 'previewing' });
  });

  it('a file that is not on the device ends in the fixed sentence, and clearing it lets the owner try again', async () => {
    const { files, readAttachment } = setup(vi.fn(async () => { throw new SaveSphereError('unavailable', 'This file is not downloaded to this device, and it could not be fetched.', 'blob-unavailable'); }));
    await files.save('a1');
    expect(files.stateOf('a1')).toEqual({ status: 'failed', message: 'This file is not downloaded to this device, and it could not be fetched.' });
    expect(downloaded).not.toHaveBeenCalled();
    files.clear('a1');
    expect(files.stateOf('a1')).toBeUndefined();
    readAttachment.mockResolvedValueOnce(file());
    await files.save('a1');
    expect(downloaded).toHaveBeenCalledTimes(1);
  });

  it('never repeats unknown error text', async () => {
    const { files } = setup(vi.fn(async () => { throw new Error('C:\\secret\\path'); }));
    await files.preview('a1');
    expect(files.stateOf('a1')).toEqual({ status: 'failed', message: 'The file could not be read from the local copy.' });
  });

  it('revokes the oldest object URL past the limit and returns that file to idle', async () => {
    const { files } = setup();
    for (let i = 0; i <= PREVIEW_URLS_MAX; i++) await files.preview(`f${i}`);
    expect(revoked).toEqual([created[0]]);
    expect(files.stateOf('f0')).toBeUndefined();
    expect(files.stateOf(`f${PREVIEW_URLS_MAX}`)).toMatchObject({ status: 'previewing' });
  });

  it('revokes every URL when destroyed', async () => {
    const { files } = setup();
    await files.preview('a');
    await files.preview('b');
    TestBed.resetTestingModule();
    expect(revoked.sort()).toEqual([...created].sort());
    expect(files.supported).toBe(true);
  });
});
