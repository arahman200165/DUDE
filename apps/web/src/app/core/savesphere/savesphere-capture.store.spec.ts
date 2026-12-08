import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import type { CaptureDraft, CaptureSubmitter } from './savesphere-capture';
import { CAPTURE_SUBMITTER } from './savesphere-capture-submitter';
import { SaveSphereCaptureStore } from './savesphere-capture.store';
import { SaveSphereError } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';
import { createFakeSaveSpherePort } from './testing/fake-savesphere-port';

const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const KEY = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11';
const draft: CaptureDraft = { idempotencyKey: KEY, channel: 'quick', clientAt: '2026-12-08T10:00:00.000Z', text: 'hi' };
const receipt = (key: string, itemId = 'i1') => ({ itemId, key, channel: 'drop' as const, outcome: 'created' as const, duplicate: false });

function setup(submit: CaptureSubmitter['submit'] = async (d) => receipt(d.idempotencyKey), overrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}) {
  TestBed.resetTestingModule();
  const submitter = { submit: vi.fn(submit) };
  const port = createFakeSaveSpherePort(overrides);
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: port }, { provide: CAPTURE_SUBMITTER, useValue: submitter }] });
  return { store: TestBed.inject(SaveSphereCaptureStore), submitter, port };
}

describe('SaveSphereCaptureStore', () => {
  it('submits through the submitter, answers the receipt view and refreshes the inbox count', async () => {
    const { store, submitter, port } = setup();
    const result = await store.submit(draft, []);
    expect(result).toMatchObject({ ok: true, view: { label: 'saved to Hub', message: 'Saved to inbox.' } });
    expect(submitter.submit).toHaveBeenCalledWith(draft, [], expect.any(Object));
    await flush();
    expect(port.inboxCount).toHaveBeenCalled();
  });

  it('never throws: a failure is a fixed sentence and the store is not busy afterwards', async () => {
    const { store } = setup(async () => { throw new SaveSphereError('unreachable', 'You are offline, so nothing was saved.'); });
    const result = await store.submit(draft, []);
    expect(result).toEqual({ ok: false, message: 'You are offline, so nothing was saved.' });
    expect(store.busy()).toBe(false);
  });

  it('is busy while a capture is in flight and reports upload progress', async () => {
    let release: (() => void) | undefined;
    const { store } = setup((d, _files, options) => new Promise((resolve) => {
      options?.onProgress?.({ fileIndex: 0, fileCount: 1, receivedBytes: 1, totalBytes: 2 });
      release = () => resolve(receipt(d.idempotencyKey));
    }));
    const pending = store.submit(draft, []);
    expect(store.busy()).toBe(true);
    expect(store.progress()).toMatchObject({ receivedBytes: 1 });
    release?.();
    await pending;
    expect(store.busy()).toBe(false);
    expect(store.progress()).toBeNull();
  });

  it('does nothing where there is no inbox', async () => {
    const { store, submitter } = setup(undefined, { capabilities: { history: false, purge: false, markReviewed: false, vault: false, inbox: false } });
    expect(store.available).toBe(false);
    expect(await store.submit(draft, [])).toMatchObject({ ok: false });
    expect(submitter.submit).not.toHaveBeenCalled();
  });

  describe('submitDrop', () => {
    it('captures each dropped item on the drop channel with its own key, one after another, and says it once', async () => {
      const { store, submitter } = setup();
      const a = new File(['a'], 'a.txt');
      const b = new File(['b'], 'b.txt');
      await store.submitDrop([{ kind: 'file', file: a }, { kind: 'file', file: b }, { kind: 'url', url: 'https://a.test/x' }, { kind: 'text', text: 'note' }]);
      expect(submitter.submit).toHaveBeenCalledTimes(4);
      const drafts = submitter.submit.mock.calls.map((call) => call[0]);
      expect(drafts.every((d) => d.channel === 'drop')).toBe(true);
      expect(new Set(drafts.map((d) => d.idempotencyKey)).size).toBe(4);
      expect(submitter.submit.mock.calls[0]![1]).toEqual([a]);
      expect(drafts[2]).toMatchObject({ url: 'https://a.test/x' });
      expect(drafts[3]).toMatchObject({ text: 'note' });
      expect(store.notice()).toEqual({ kind: 'info', text: 'Saved 4 items to inbox.' });
    });

    it('links to the item when a single thing was saved', async () => {
      const { store } = setup();
      await store.submitDrop([{ kind: 'text', text: 'one' }]);
      expect(store.notice()).toMatchObject({ kind: 'info', text: 'Saved 1 item to inbox.', itemId: 'i1' });
    });

    it('counts failures and skipped folders in the notice, without stopping', async () => {
      let n = 0;
      const { store, submitter } = setup(async (d) => {
        n += 1;
        if (n === 1) throw new SaveSphereError('unreachable', 'You are offline, so nothing was saved.');
        return receipt(d.idempotencyKey);
      });
      await store.submitDrop([{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }], 1);
      expect(submitter.submit).toHaveBeenCalledTimes(2);
      const notice = store.notice();
      expect(notice?.kind).toBe('error');
      expect(notice?.text).toContain('Saved 1 item to inbox; 1 could not be saved.');
      expect(notice?.text).toContain('You are offline');
      expect(notice?.text).toContain('skipped');
      store.dismissNotice();
      expect(store.notice()).toBeNull();
    });

    it('says a dropped folder cannot be captured when that is all there was', async () => {
      const { store, submitter } = setup();
      await store.submitDrop([], 1);
      expect(submitter.submit).not.toHaveBeenCalled();
      expect(store.notice()).toMatchObject({ kind: 'error', text: expect.stringContaining('Folders cannot be captured') });
    });

    it('refuses an over-long dropped text without sending it', async () => {
      const { store, submitter } = setup();
      await store.submitDrop([{ kind: 'text', text: 'x'.repeat(256 * 1024 + 1) }]);
      expect(submitter.submit).not.toHaveBeenCalled();
      expect(store.notice()?.kind).toBe('error');
    });
  });
});
